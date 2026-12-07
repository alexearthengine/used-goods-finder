// @UsedGoodsETBot on Cloudflare Workers (webhook). English / Amharic.
// Sell flow: photos -> item -> category -> price -> area -> location (optional) -> phone -> preview -> submit
// Admin approves/rejects; approved listings are served at /api/listings (+ /img/<key>) for the Mini App.
import { S, CAT_IDS, SUB_EN } from "./strings.js";
import { extrasApi, shareCard, sellerButtons, onExtraCallback, onEditPriceText, insights, isExpired } from "./extras.js";
import { alertsApi, checkChannel, matchAndNotify, startAlert, listAlerts, onAlertText, onAlertCallback } from "./alerts.js";
import { channelOn, channelUrl, postToChannel, updateChannelPost, expireChannelPosts, channelSetup, CLOSED } from "./channel.js";

const MAX_PHOTOS = 5;
const MAX_ACTIVE = 10;
const SESSION_TTL = 2 * 60 * 60; // seconds (includes time to pay with telebirr)
const MAX_AGE_DAYS = 30;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/tg" && req.method === "POST") {
        if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("no", { status: 403 });
        const update = await req.json();
        try { await handleUpdate(update, env, ctx); } catch (e) { console.error("update failed", e.stack || e); }
        return new Response("ok"); // always 200 so Telegram doesn't retry forever
      }
      if (url.pathname === "/api/listings") return listingsApi(env, url);
      if (url.pathname === "/api/alerts") return alertsApi(req, env);
      if (url.pathname.startsWith("/img/")) return image(env, url.pathname.slice(5), ctx, req);
      const ex = await extrasApi(req, env, url);
      if (ex) return ex;
      if (url.pathname === "/") return new Response("Used Goods bot is running.");
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error(e.stack || e);
      return new Response("error", { status: 500 });
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkChannel(env).catch((e) => console.error("cron", e.stack || e)));
    ctx.waitUntil(expireChannelPosts(env).catch((e) => console.error("cron channel", e.stack || e)));
  },
};

// ---------------- Telegram API ----------------
export async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) console.warn(method, j.description);
  return j;
}
export const send = (env, chat_id, text, reply_markup) => tg(env, "sendMessage", { chat_id, text, reply_markup, disable_web_page_preview: true });
export const ikb = (rows) => ({ inline_keyboard: rows });
export const rkb = (rows) => ({ keyboard: rows, resize_keyboard: true, one_time_keyboard: true });
const NO_KB = { remove_keyboard: true };
// posting fee: FEE_PCT % of the price, rounded up to whole birr, at least FEE_MIN
// free launch period: no fee before FEE_FREE_UNTIL (YYYY-MM-DD, UTC)
export const feeFree = (env) => !!env.FEE_FREE_UNTIL && new Date().toISOString().slice(0, 10) < env.FEE_FREE_UNTIL;
const feeFor = (env, price) => feeFree(env) ? 0 : Math.max(+env.FEE_MIN || 10, Math.ceil(price * (+env.FEE_PCT || 1) / 100));
const birr = (n) => Math.round(n).toLocaleString("en-US");
// telebirr transaction number: 8–20 letters+digits (both present). Accepts a pasted SMS if it holds exactly one such token.
function parseTxn(s) {
  s = String(s).trim();
  if (s.length <= 30) s = s.replace(/[\s-]/g, "");  // "CL41 ABCD12" typed with spaces
  const toks = (s.toUpperCase().match(/[A-Z0-9]{8,20}/g) || []).filter((t) => /[A-Z]/.test(t) && /\d/.test(t));
  const uniq = [...new Set(toks)];
  return uniq.length === 1 ? uniq[0] : null;
}

// ---------------- helpers ----------------
export const nowUtc = () => new Date().toISOString().slice(0, 19).replace("T", " ");
export const isAdmin = (env, id) => env.ADMIN_IDS.split(",").map((x) => +x.trim()).includes(id);

export async function langOf(env, user) {
  const r = await env.DB.prepare("SELECT lang FROM langs WHERE user_id=?").bind(user.id).first();
  if (r) return r.lang;
  return (user.language_code || "").startsWith("am") ? "am" : "en";
}
export async function langById(env, id) {
  const r = await env.DB.prepare("SELECT lang FROM langs WHERE user_id=?").bind(id).first();
  return S[r ? r.lang : "en"];
}
const setLang = (env, id, lang) =>
  env.DB.prepare("INSERT INTO langs(user_id,lang) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET lang=excluded.lang").bind(id, lang).run();

export async function getSession(env, uid) {
  const r = await env.DB.prepare("SELECT state,data,updated FROM sessions WHERE user_id=?").bind(uid).first();
  if (!r || Date.now() / 1000 - r.updated > SESSION_TTL) return null;
  return { state: r.state, data: JSON.parse(r.data) };
}
export const setSession = (env, uid, state, data) =>
  env.DB.prepare("INSERT INTO sessions(user_id,state,data,updated) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,data=excluded.data,updated=excluded.updated")
    .bind(uid, state, JSON.stringify(data), Math.floor(Date.now() / 1000)).run();
export const clearSession = (env, uid) => env.DB.batch([
  env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(uid),
  env.DB.prepare("DELETE FROM pending_photos WHERE user_id=?").bind(uid),
]);

const MULT = { "ሺ": 1000, "ሺህ": 1000, k: 1000, K: 1000, "ሚሊዮን": 1e6 };
export function parsePrice(s) {
  const m = /(\d[\d,]*(?:\.\d+)?)\s*(ሺህ|ሺ|ሚሊዮን|k|K)?/.exec(s || "");
  if (!m) return null;
  const v = parseFloat(m[1].replace(/,/g, "")) * (MULT[m[2]] || 1);
  return v > 0 && v < 1e8 ? v : null;
}
function normPhone(s) {
  const d = String(s || "").replace(/\D/g, "");
  if (d.startsWith("251") && d.length === 12) return "+" + d;
  if (d.startsWith("0") && d.length === 10) return "+251" + d.slice(1);
  if (d.length === 9 && "79".includes(d[0])) return "+251" + d;
  return null;
}
export function caption(x, T, status = true) {
  const L = [`🛍 ${x.item}`, `💰 ${Math.round(x.price).toLocaleString("en-US")} ${T.birr}${x.old_price ? ` (${T.was} ${Math.round(x.old_price).toLocaleString("en-US")})` : ""}`, `📍 ${x.area}`, `🏷 ${T.cats[x.cat] || x.cat}`];
  if (x.phones && x.phones.length) L.push(`📞 ${x.phones[0]}`);
  if (x.handle) L.push(`💬 @${x.handle}`);
  if (x.loc) L.push(`🗺 https://maps.google.com/?q=${x.loc[0]},${x.loc[1]}`);
  if (status && x.status) {
    if (x.views) L.push(T.views.replace("{n}", x.views));
    const st = x.expired ? "expired" : x.status;
    L.push(`\n${T.f_status}: ${T.status[st] || st}  ·  U-${x.uid}`);
  }
  return L.join("\n");
}
export const rowToListing = (r) => ({ ...r, phones: JSON.parse(r.phones), loc: r.loc ? JSON.parse(r.loc) : null,
  photo_ids: JSON.parse(r.photo_ids), photo_keys: JSON.parse(r.photo_keys) });
export const mainMenu = (env, T) => ikb([[{ text: T.browse, web_app: { url: env.APP_URL } }],
  [{ text: T.sell, callback_data: "sell" }, { text: T.mine, callback_data: "mine" }],
  [{ text: T.alerts_btn, callback_data: "alerts" }, { text: T.langbtn, callback_data: "lang" }],
  ...(channelOn(env) ? [[{ text: T.channel_btn, url: channelUrl(env) }]] : [])]);

// ---------------- update router ----------------
async function handleUpdate(u, env, ctx) {
  if (u.callback_query) return onCallback(u.callback_query, env, ctx);
  const m = u.message;
  if (!m || m.chat.type !== "private") return;
  const user = m.from;
  const T = S[await langOf(env, user)];
  const text = (m.text || "").trim();

  if (text.startsWith("/")) {
    const [cmd, arg = ""] = text.split(/\s+/, 2);
    const c = cmd.split("@")[0];
    if (c === "/start") {
      const mm = /^(sell|mine)(?:_(en|am))?$/.exec(arg);
      if (mm && mm[2]) await setLang(env, user.id, mm[2]);
      const T2 = S[await langOf(env, user)];
      if (mm && mm[1] === "sell") return sellStart(env, user, m.chat.id, T2);
      await clearSession(env, user.id);
      if (mm && mm[1] === "mine") return myListings(env, user, m.chat.id, T2);
      const im = /^item_(u?\d+)$/.exec(arg);
      if (im) return shareCard(env, m.chat.id, im[1], T2);
      if (/^alerts?(_(en|am))?$/.test(arg)) { if (arg.includes("_")) await setLang(env, user.id, arg.split("_")[1]); return listAlerts(env, user, m.chat.id, S[await langOf(env, user)]); }
      return send(env, m.chat.id, T2.welcome, mainMenu(env, T2));
    }
    if (c === "/sell") return sellStart(env, user, m.chat.id, T);
    if (c === "/mylistings") { await clearSession(env, user.id); return myListings(env, user, m.chat.id, T); }
    if (c === "/language") return toggleLang(env, user, m.chat.id);
    if (c === "/alert") return startAlert(env, user, m.chat.id, T);
    if (c === "/alerts") { await clearSession(env, user.id); return listAlerts(env, user, m.chat.id, T); }
    if (c === "/cancel") return cancel(env, user, m.chat.id, T);
    if (c === "/insights" && isAdmin(env, user.id)) return insights(env, m.chat.id);
    if (c === "/channelsetup" && isAdmin(env, user.id)) return channelSetup(env, m.chat.id);
  }

  const s = await getSession(env, user.id);
  if (!s) return send(env, m.chat.id, T.welcome, mainMenu(env, T));
  const d = s.data;
  const chat = m.chat.id;
  if (s.state.startsWith("ALERT_") && (await onAlertText(env, user, chat, T, s, text))) return;
  if (s.state === "EDIT_PRICE") return onEditPriceText(env, user, chat, T, s, text);

  switch (s.state) {
    case "PHOTOS": {
      if (!m.photo) return send(env, chat, T.need_photo);
      const sizes = m.photo;
      const best = [...sizes].reverse().find((p) => Math.max(p.width, p.height) <= 1280) || sizes[sizes.length - 1];
      await env.DB.prepare("INSERT OR IGNORE INTO pending_photos(user_id,msg_id,file_id) VALUES(?,?,?)").bind(user.id, m.message_id, best.file_id).run();
      await setSession(env, user.id, "PHOTOS", d);
      // albums arrive as several updates: answer once, after the last one
      ctx.waitUntil((async () => {
        await new Promise((r) => setTimeout(r, 1500));
        const last = await env.DB.prepare("SELECT MAX(msg_id) mx, COUNT(*) n FROM pending_photos WHERE user_id=?").bind(user.id).first();
        if (last.mx !== m.message_id) return;
        const n = Math.min(last.n, MAX_PHOTOS);
        await send(env, chat, T.got_photos.replace("{n}", n) + (n < MAX_PHOTOS ? T.send_more : ""),
          ikb([[{ text: T.photos_done, callback_data: "photos_done" }]]));
      })());
      return;
    }
    case "ITEM": {
      if (text.length < 2 || text.length > 120) return send(env, chat, T.item_len);
      d.item = text;
      await setSession(env, user.id, "CAT", d);
      const rows = [];
      for (let i = 0; i < CAT_IDS.length; i += 2) rows.push(CAT_IDS.slice(i, i + 2).map((c) => ({ text: T.cats[c], callback_data: "cat:" + c })));
      return send(env, chat, T.s3, ikb(rows));
    }
    case "PRICE": {
      const p = parsePrice(text);
      if (!p) return send(env, chat, T.bad_price);
      d.price = p;
      await setSession(env, user.id, "AREA", d);
      return send(env, chat, T.s5);
    }
    case "AREA": {
      if (text.length < 2 || text.length > 60) return send(env, chat, T.area_len);
      d.area = text;
      await setSession(env, user.id, "LOC", d);
      return send(env, chat, T.s6, rkb([[{ text: T.loc_btn, request_location: true }], [{ text: T.loc_skip }]]));
    }
    case "LOC": {
      const loc = m.location || (m.venue && m.venue.location);
      if (loc) {
        if (!(loc.latitude >= 3 && loc.latitude <= 15 && loc.longitude >= 33 && loc.longitude <= 48)) return send(env, chat, T.loc_out);
        d.loc = [+loc.latitude.toFixed(6), +loc.longitude.toFixed(6)];
      } else if ([S.en.loc_skip, S.am.loc_skip].includes(text)) d.loc = null;
      else return send(env, chat, T.loc_need);
      await setSession(env, user.id, "PHONE", d);
      const kb = [[{ text: T.phone_btn, request_contact: true }]];
      if (user.username) kb.push([{ text: T.phone_skip }]);
      return send(env, chat, T.s7, rkb(kb));
    }
    case "PHONE": {
      let ph;
      d.verified = !!(m.contact && m.contact.user_id === user.id);
      if (m.contact) ph = normPhone(m.contact.phone_number);
      else if ([S.en.phone_skip, S.am.phone_skip].includes(text) && user.username) ph = "";
      else ph = normPhone(text);
      if (ph === null) return send(env, chat, T.bad_phone);
      d.phones = ph ? [ph] : [];
      d.handle = user.username || null;
      d.fee = feeFor(env, d.price);
      await setSession(env, user.id, "CONFIRM", d);
      const first = await env.DB.prepare("SELECT file_id FROM pending_photos WHERE user_id=? ORDER BY msg_id LIMIT 1").bind(user.id).first();
      await send(env, chat, T.preview, NO_KB);
      return tg(env, "sendPhoto", { chat_id: chat, photo: first.file_id, caption: caption(d, T, false) + (d.fee ? T.fee_note.replace("{fee}", birr(d.fee)) : T.fee_free.replace("{date}", env.FEE_FREE_UNTIL)),
        reply_markup: ikb([[{ text: T.submit, callback_data: "submit" }, { text: T.cancel_btn, callback_data: "cancel" }]]) });
    }
    case "PAY": {
      const img = m.photo ? m.photo[m.photo.length - 1].file_id
        : m.document && /^image\//.test(m.document.mime_type || "") ? m.document.file_id : null;
      if (!img) return send(env, chat, T.pay_need, ikb([[{ text: T.cancel_btn, callback_data: "cancel" }]]));
      // first screenshot wins (an album sends several updates)
      const c = await env.DB.prepare("UPDATE sessions SET state='PAY_TXN' WHERE user_id=? AND state='PAY'").bind(user.id).run();
      if (!c.meta.changes) return;
      d.pay_file = img;
      d.pay_doc = !m.photo;
      await setSession(env, user.id, "PAY_TXN", d);
      return send(env, chat, T.pay_got + "\n\n" + T.pay_txn, ikb([[{ text: T.cancel_btn, callback_data: "cancel" }]]));
    }
    case "PAY_TXN": {
      if (!text) return;  // extra screenshots from an album
      const txn = parseTxn(text);
      const kb = ikb([[{ text: T.cancel_btn, callback_data: "cancel" }]]);
      if (!txn) return send(env, chat, T.bad_txn, kb);
      // a number may be reused only if its earlier listing was rejected for its content (the payment itself was fine)
      const dup = await env.DB.prepare(
        "SELECT uid FROM listings WHERE pay_txn=? AND NOT (status='rejected' AND IFNULL(pay_status,'')<>'nopay') LIMIT 1").bind(txn).first();
      if (dup) return send(env, chat, T.dup_txn, kb);
      const c = await env.DB.prepare("UPDATE sessions SET state='SUBMITTING' WHERE user_id=? AND state='PAY_TXN'").bind(user.id).run();
      if (!c.meta.changes) return;
      d.pay_txn = txn;
      return submit(env, user, chat, d, T, ctx);
    }
    default:
      return send(env, chat, T.welcome, mainMenu(env, T));
  }
}

async function onCallback(q, env, ctx) {
  const user = q.from;
  const chat = q.message.chat.id;
  const T = S[await langOf(env, user)];
  const data = q.data || "";
  const answer = (text, show_alert = false) => tg(env, "answerCallbackQuery", { callback_query_id: q.id, text, show_alert });

  if (data === "sell") { await answer(); return sellStart(env, user, chat, T); }
  if (data === "mine") { await answer(); await clearSession(env, user.id); return myListings(env, user, chat, T); }
  if (data === "lang") { await answer(); return toggleLang(env, user, chat); }
  if (data === "cancel") { await answer(); return cancel(env, user, chat, T); }

  if (await onAlertCallback(env, q, T, answer)) return;
  if (await onExtraCallback(env, q, T, answer)) return;
  let m;
  if ((m = /^(ok|no|nopay):(\d+)$/.exec(data))) return review(env, q, m[1], +m[2], answer);
  if ((m = /^(sold|del):(\d+)$/.exec(data))) return sellerAction(env, q, m[1], +m[2], T, answer);

  const s = await getSession(env, user.id);
  if (!s) { await answer(); return send(env, chat, T.welcome, mainMenu(env, T)); }
  const d = s.data;

  if (data === "photos_done" && s.state === "PHOTOS") {
    await answer();
    const n = (await env.DB.prepare("SELECT COUNT(*) n FROM pending_photos WHERE user_id=?").bind(user.id).first()).n;
    if (!n) return send(env, chat, T.need_one);
    await setSession(env, user.id, "ITEM", d);
    return send(env, chat, T.s2);
  }
  if (data.startsWith("cat:") && s.state === "CAT" && CAT_IDS.includes(data.slice(4))) {
    await answer();
    d.cat = data.slice(4);
    await setSession(env, user.id, "PRICE", d);
    await tg(env, "editMessageText", { chat_id: chat, message_id: q.message.message_id, text: T.cat_chosen.replace("{c}", T.cats[d.cat]) });
    return send(env, chat, T.s4);
  }
  if (data === "submit" && s.state === "CONFIRM") {
    await answer();
    d.fee = feeFor(env, d.price);
    await tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: q.message.message_id, reply_markup: ikb([]) });
    if (!d.fee) {  // launch period: no payment step
      const c = await env.DB.prepare("UPDATE sessions SET state='SUBMITTING' WHERE user_id=? AND state='CONFIRM'").bind(user.id).run();
      if (!c.meta.changes) return;
      return submit(env, user, chat, d, T, ctx);
    }
    await setSession(env, user.id, "PAY", d);
    return send(env, chat, T.pay.replace("{fee}", birr(d.fee)).replace("{acct}", env.TELEBIRR_ACCOUNT),
      ikb([[{ text: T.cancel_btn, callback_data: "cancel" }]]));
  }
  return answer();
}

// ---------------- flows ----------------
async function sellStart(env, user, chat, T) {
  const n = (await env.DB.prepare("SELECT COUNT(*) n FROM listings WHERE seller_id=? AND status IN ('pending','approved')").bind(user.id).first()).n;
  if (n >= MAX_ACTIVE) return send(env, chat, T.too_many.replace("{n}", n));
  await clearSession(env, user.id);
  await setSession(env, user.id, "PHOTOS", {});
  return send(env, chat, T.s1.replace("{n}", MAX_PHOTOS), NO_KB);
}

async function toggleLang(env, user, chat) {
  const cur = await langOf(env, user);
  await setLang(env, user.id, cur === "am" ? "en" : "am");
  const T = S[cur === "am" ? "en" : "am"];
  return send(env, chat, T.lang_set + "\n\n" + T.welcome, mainMenu(env, T));
}

async function cancel(env, user, chat, T) {
  await clearSession(env, user.id);
  await send(env, chat, T.cancelled, NO_KB);
  return send(env, chat, T.what_next, mainMenu(env, T));
}

async function submit(env, user, chat, d, T, ctx) {
  const photos = (await env.DB.prepare("SELECT file_id FROM pending_photos WHERE user_id=? ORDER BY msg_id LIMIT ?").bind(user.id, MAX_PHOTOS).all()).results.map((r) => r.file_id);
  if (!photos.length || !d.item || !d.price) return send(env, chat, T.need_one);
  const ins = await env.DB.prepare(
    `INSERT INTO listings(status,date_utc,seller_id,seller_name,item,cat,price,area,phones,handle,loc,photo_ids,phone_verified,fee,pay_file,pay_txn)
     VALUES('pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING uid`)
    .bind(nowUtc(), user.id, [user.first_name, user.last_name].filter(Boolean).join(" "), d.item, d.cat, d.price, d.area,
      JSON.stringify(d.phones || []), d.handle, d.loc ? JSON.stringify(d.loc) : null, JSON.stringify(photos), d.verified && d.phones && d.phones.length ? 1 : 0, d.fee || null, d.pay_file || null, d.pay_txn || null).first();
  const uid = ins.uid;
  await clearSession(env, user.id);
  await send(env, chat, T.submitted.replace("{id}", uid), mainMenu(env, T));
  // copy photos into KV (Telegram file links expire), then notify admins
  ctx.waitUntil((async () => {
    const keys = [];
    for (let i = 0; i < photos.length; i++) {
      try {
        const f = await tg(env, "getFile", { file_id: photos[i] });
        const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
        const key = `u${uid}_${i}.jpg`;
        await env.PHOTOS.put(key, await r.arrayBuffer(), { metadata: { type: "image/jpeg" } });
        keys.push(key);
      } catch (e) { console.error("photo copy failed", e); }
    }
    await env.DB.prepare("UPDATE listings SET photo_keys=? WHERE uid=?").bind(JSON.stringify(keys), uid).run();
    const rec = rowToListing(await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(uid).first());
    const who = user.username ? "@" + user.username : rec.seller_name;
    for (const a of env.ADMIN_IDS.split(",").map((x) => +x.trim())) {
      const TA = await langById(env, a);
      if (photos.length > 1) await tg(env, "sendMediaGroup", { chat_id: a, media: photos.map((p) => ({ type: "photo", media: p })) });
      else await tg(env, "sendPhoto", { chat_id: a, photo: photos[0] });
      if (rec.loc) await tg(env, "sendLocation", { chat_id: a, latitude: rec.loc[0], longitude: rec.loc[1] });
      const payCap = `💳 telebirr screenshot · U-${uid}\nExpected: ${birr(d.fee)} birr → ${env.TELEBIRR_ACCOUNT}\nTransaction no.: ${d.pay_txn || "—"}`;
      if (d.pay_file) await tg(env, d.pay_doc ? "sendDocument" : "sendPhoto", { chat_id: a, [d.pay_doc ? "document" : "photo"]: d.pay_file, caption: payCap });
      const feeLine = d.fee ? `💳 Fee: ${birr(d.fee)} birr · Txn ${d.pay_txn || "—"} (match it with the screenshot and your telebirr SMS)` : "🎉 Free (launch period)";
      const rows = d.fee
        ? [[{ text: "✅ Paid · Approve", callback_data: `ok:${uid}` }, { text: "❌ Reject", callback_data: `no:${uid}` }],
          [{ text: "💳 Payment not received", callback_data: `nopay:${uid}` }]]
        : [[{ text: "✅ Approve", callback_data: `ok:${uid}` }, { text: "❌ Reject", callback_data: `no:${uid}` }]];
      await send(env, a, `🆕 New listing for review / አዲስ እቃ ለግምገማ\nFrom: ${who} (id ${user.id})\n${feeLine}${channelOn(env) ? `\n📢 Approving also posts it to ${env.CHANNEL}` : ""}\n\n${caption(rec, TA)}`, ikb(rows));
    }
  })());
}

async function review(env, q, act, uid, answer) {
  if (!isAdmin(env, q.from.id)) return answer("Not allowed", true);
  const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(uid).first();
  if (!r || r.status !== "pending") return answer("Already handled");
  const status = act === "ok" ? "approved" : "rejected";
  const now = nowUtc();
  if (act === "ok") await env.DB.prepare("UPDATE listings SET status=?, reviewed_utc=?, date_utc=? WHERE uid=?").bind(status, now, now, uid).run();
  else await env.DB.prepare("UPDATE listings SET status=?, reviewed_utc=?, pay_status=? WHERE uid=?")
    .bind(status, now, act === "nopay" ? "nopay" : null, uid).run();
  await answer("Done");
  await tg(env, "editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text: q.message.text + `\n\n→ ${act === "nopay" ? "REJECTED (payment not received)" : status.toUpperCase()}` });
  const TS = await langById(env, r.seller_id);
  const posted = act === "ok" ? await postToChannel(env, uid) : null;
  await send(env, r.seller_id, TS[act === "ok" ? "approved" : act === "nopay" ? "rejected_pay" : "rejected"].replace("{id}", uid).replace("{item}", r.item)
    + (posted ? TS.posted_ch.replace("{ch}", env.CHANNEL) : ""),
    act === "ok" ? mainMenu(env, TS) : undefined);
  if (act === "ok") {
    const fresh = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(uid).first();
    await matchAndNotify(env, [toPublic(fresh, env.WORKER_URL)], r.seller_id);
  }
}

async function myListings(env, user, chat, T) {
  const rows = (await env.DB.prepare("SELECT * FROM listings WHERE seller_id=? AND status IN ('pending','approved') ORDER BY uid DESC LIMIT 10").bind(user.id).all()).results;
  if (!rows.length) return send(env, chat, T.none, mainMenu(env, T));
  for (const r of rows.map(rowToListing)) {
    r.expired = isExpired(r);
    const kb = sellerButtons(r, T);
    if (r.photo_ids.length) await tg(env, "sendPhoto", { chat_id: chat, photo: r.photo_ids[0], caption: caption(r, T), reply_markup: kb });
    else await send(env, chat, caption(r, T), kb);
  }
}

async function sellerAction(env, q, act, uid, T, answer) {
  const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(uid).first();
  if (!r || (r.seller_id !== q.from.id && !isAdmin(env, q.from.id))) return answer(T.not_found, true);
  const status = act === "sold" ? "sold" : "deleted";
  await env.DB.prepare("UPDATE listings SET status=? WHERE uid=?").bind(status, uid).run();
  await updateChannelPost(env, uid, act === "sold" ? CLOSED.sold : CLOSED.gone);
  await answer(T.updated);
  const text = caption(rowToListing({ ...r, status }), T);
  if (q.message.photo) await tg(env, "editMessageCaption", { chat_id: q.message.chat.id, message_id: q.message.message_id, caption: text });
  else await tg(env, "editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text });
}

// ---------------- public API for the Mini App ----------------
async function listingsApi(env, url) {
  const cutoff = new Date(Date.now() - MAX_AGE_DAYS * 864e5).toISOString().slice(0, 19).replace("T", " ");
  const rows = (await env.DB.prepare("SELECT * FROM listings WHERE status='approved' AND date_utc>=? ORDER BY date_utc DESC").bind(cutoff).all()).results;
  const listings = rows.map((r) => toPublic(r, url.origin));
  return new Response(JSON.stringify({ count: listings.length, listings }), {
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "public, max-age=30" },
  });
}

export function toPublic(row, base) {
  const r = rowToListing(row);
  return {
    id: "u" + r.uid, date: r.date_utc, item: r.item, price: r.price, old_price: r.old_price || null,
    discount_pct: r.old_price ? Math.round((1 - r.price / r.old_price) * 100) : null, verified: !!r.phone_verified,
    area: r.area, code: "U-" + r.uid, cat: r.cat, sub: SUB_EN[r.cat] || "Other", repost: false,
    phones: r.phones, handle: r.handle, views: r.views || null, source: "user", link: null,
    loc: r.loc ? [+r.loc[0].toFixed(3), +r.loc[1].toFixed(3)] : null, // ~100 m, protects sellers' exact address
    photos: r.photo_keys.map((k) => `${base}/img/${k}`),
  };
}

async function image(env, key, ctx, req) {
  if (!/^u\d+_\d+\.jpg$/.test(key)) return new Response("bad", { status: 400 });
  const cache = caches.default;
  const hit = await cache.match(req);
  if (hit) return hit;
  const v = await env.PHOTOS.get(key, "arrayBuffer");
  if (!v) return new Response("not found", { status: 404 });
  const res = new Response(v, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=604800", "access-control-allow-origin": "*" } });
  ctx.waitUntil(cache.put(req, res.clone()));
  return res;
}
