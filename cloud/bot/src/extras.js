// Buyer reports (sold / scam / wrong) + hidden items, view counts, search log + /insights,
// share cards (/start item_<id>), seller price edits (price-drop alerts) and renewals.
import { tg, send, ikb, setSession, clearSession, parsePrice, mainMenu, toPublic, rowToListing, caption, isAdmin, nowUtc } from "./index.js";
import { verifyInitData, matchAndNotify } from "./alerts.js";
import { updateChannelPost, postToChannel, CLOSED } from "./channel.js";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" };
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS, ...extra } });
const SOLD_REPORTS_TO_HIDE = 2;
const RENEW_AFTER_DAYS = 3;
const MAX_AGE_DAYS = 30;

// ---------------- public API ----------------
export async function extrasApi(req, env, url) {
  const p = url.pathname;
  if (!["/api/hidden", "/api/report", "/api/view", "/api/search"].includes(p)) return null;
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  if (p === "/api/hidden") {
    const ids = (await env.DB.prepare("SELECT listing_id FROM hidden").all()).results.map((r) => r.listing_id);
    return json({ ids }, 200, { "cache-control": "public, max-age=60" });
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const b = await req.json().catch(() => ({}));

  if (p === "/api/view") { // seller listings only; anonymous counter
    const m = /^u(\d+)$/.exec(String(b.id || ""));
    if (m) await env.DB.prepare("UPDATE listings SET views=views+1 WHERE uid=? AND status='approved'").bind(+m[1]).run();
    return json({ ok: true });
  }
  if (p === "/api/search") { // anonymous: what people look for, and what they don't find
    const q = String(b.q || "").trim().toLowerCase().slice(0, 60);
    if (q.length >= 2) await env.DB.prepare("INSERT INTO searches(q,cat,results,ts) VALUES(?,?,?,?)")
      .bind(q, b.cat || null, Math.max(0, Math.min(9999, +b.results || 0)), nowUtc()).run();
    return json({ ok: true });
  }
  // /api/report
  const user = await verifyInitData(env, b.initData || "");
  if (!user) return json({ error: "auth" }, 401);
  const id = String(b.id || "");
  const reason = ["sold", "scam", "wrong"].includes(b.reason) ? b.reason : null;
  if (!/^(u?\d+)$/.test(id) || !reason) return json({ error: "bad" }, 400);
  await env.DB.prepare("INSERT OR IGNORE INTO reports(listing_id,user_id,reason,ts) VALUES(?,?,?,?)").bind(id, user.id, reason, nowUtc()).run();
  const soldCount = (await env.DB.prepare("SELECT COUNT(DISTINCT user_id) n FROM reports WHERE listing_id=? AND reason='sold'").bind(id).first()).n;
  if (isAdmin(env, user.id) || (reason === "sold" && soldCount >= SOLD_REPORTS_TO_HIDE)) {
    await hide(env, id, reason);
  }
  if (reason !== "sold" || soldCount === SOLD_REPORTS_TO_HIDE) await tellAdmins(env, id, reason, user, soldCount);
  return json({ ok: true });
}

async function hide(env, id, reason) {
  await env.DB.prepare("INSERT OR IGNORE INTO hidden(listing_id,reason,ts) VALUES(?,?,?)").bind(id, reason, nowUtc()).run();
  const m = /^u(\d+)$/.exec(id);
  if (m && reason === "sold") await env.DB.prepare("UPDATE listings SET status='sold' WHERE uid=? AND status='approved'").bind(+m[1]).run();
  if (m) await updateChannelPost(env, +m[1], reason === "sold" ? CLOSED.sold : CLOSED.gone);
}

async function tellAdmins(env, id, reason, user, soldCount) {
  const label = { sold: "🏷 reported SOLD", scam: "⚠️ reported as SCAM / suspicious", wrong: "❓ reported WRONG info" }[reason];
  const x = await findListing(env, id);
  const who = user.username ? "@" + user.username : user.first_name;
  const txt = `${label}\nItem ${id}: ${x ? x.item + " · " + Math.round(x.price || 0).toLocaleString("en-US") + " ብር · " + (x.area || "") : "(not found)"}\n` +
    `By ${who} (id ${user.id})${reason === "sold" ? ` · ${soldCount} sold reports, auto-hidden` : ""}`;
  for (const a of env.ADMIN_IDS.split(",").map((s) => +s.trim())) {
    await send(env, a, txt, ikb([[{ text: "🙈 Hide", callback_data: `hide:${id}` }, { text: "👁 Keep / unhide", callback_data: `keep:${id}` }],
      [{ text: "🛍 Open", web_app: { url: `${env.APP_URL}?item=${id}` } }]]));
  }
}

// a listing by app id: "u12" from D1, numeric from the published channel data
export async function findListing(env, id) {
  const m = /^u(\d+)$/.exec(id);
  if (m) {
    const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(+m[1]).first();
    return r ? toPublic(r, env.WORKER_URL) : null;
  }
  const r = await fetch(`${env.APP_URL}data/listings.json`, { cf: { cacheTtl: 300 } });
  if (!r.ok) return null;
  return (await r.json()).listings.find((x) => String(x.id) === id) || null;
}

// ---------------- share card: t.me/UsedGoodsETBot?start=item_<id> ----------------
export async function shareCard(env, chat, id, T) {
  const x = await findListing(env, id);
  if (!x) return send(env, chat, T.share_gone, mainMenu(env, T));
  const price = x.price != null ? `${Math.round(x.price).toLocaleString("en-US")} ${T.birr}` : "";
  const cap = `🛍 ${x.item}\n💰 ${price}${x.old_price ? ` (${T.was} ${Math.round(x.old_price).toLocaleString("en-US")})` : ""}\n📍 ${x.area || "—"}`;
  const kb = ikb([[{ text: T.open_app, web_app: { url: `${env.APP_URL}?item=${x.id}` } }]]);
  const photo = x.photos && x.photos[0] ? (x.photos[0].startsWith("http") ? x.photos[0] : env.APP_URL + x.photos[0]) : null;
  return photo ? tg(env, "sendPhoto", { chat_id: chat, photo, caption: cap, reply_markup: kb }) : send(env, chat, cap, kb);
}

// ---------------- seller: my listings buttons, edit price, renew ----------------
export function isExpired(r) {
  return r.status === "approved" && (Date.now() - Date.parse(r.date_utc.replace(" ", "T") + "Z")) / 864e5 > MAX_AGE_DAYS;
}

export function sellerButtons(r, T) {
  const rows = [];
  if (r.status === "approved") rows.push([{ text: T.edit_price_btn, callback_data: `price:${r.uid}` }, { text: T.renew_btn, callback_data: `renew:${r.uid}` }]);
  rows.push([{ text: T.mark_sold, callback_data: `sold:${r.uid}` }, { text: T.delete, callback_data: `del:${r.uid}` }]);
  return ikb(rows);
}

export async function onExtraCallback(env, q, T, answer) {
  const data = q.data, user = q.from, chat = q.message.chat.id;
  let m;
  if ((m = /^price:(\d+)$/.exec(data))) {
    const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=? AND seller_id=? AND status='approved'").bind(+m[1], user.id).first();
    if (!r) { await answer(T.not_found, true); return true; }
    await answer();
    await setSession(env, user.id, "EDIT_PRICE", { uid: r.uid });
    await send(env, chat, T.ask_new_price.replace("{p}", Math.round(r.price).toLocaleString("en-US")));
    return true;
  }
  if ((m = /^renew:(\d+)$/.exec(data))) {
    const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=? AND seller_id=? AND status='approved'").bind(+m[1], user.id).first();
    if (!r) { await answer(T.not_found, true); return true; }
    const ageDays = (Date.now() - Date.parse(r.date_utc.replace(" ", "T") + "Z")) / 864e5;
    if (ageDays < RENEW_AFTER_DAYS) { await answer(T.renew_wait.replace("{d}", Math.ceil(RENEW_AFTER_DAYS - ageDays)), true); return true; }
    await env.DB.prepare("UPDATE listings SET date_utc=? WHERE uid=?").bind(nowUtc(), r.uid).run();
    if (r.channel_closed) {  // expired channel post: post it again as new
      await env.DB.prepare("UPDATE listings SET channel_msg_id=NULL, channel_closed=0 WHERE uid=?").bind(r.uid).run();
      await postToChannel(env, r.uid);
    }
    await answer(T.updated);
    await send(env, chat, T.renewed);
    return true;
  }
  if ((m = /^(hide|keep):(u?\d+)$/.exec(data))) {
    if (!isAdmin(env, user.id)) { await answer("Not allowed", true); return true; }
    if (m[1] === "hide") await hide(env, m[2], "admin");
    else {
      await env.DB.prepare("DELETE FROM hidden WHERE listing_id=?").bind(m[2]).run();
      await env.DB.prepare("DELETE FROM reports WHERE listing_id=?").bind(m[2]).run();
    }
    await answer("Done");
    await tg(env, "editMessageText", { chat_id: chat, message_id: q.message.message_id, text: q.message.text + `\n\n→ ${m[1] === "hide" ? "HIDDEN" : "KEPT / VISIBLE"}` });
    return true;
  }
  return false;
}

export async function onEditPriceText(env, user, chat, T, s, text) {
  const p = parsePrice(text);
  if (!p) return send(env, chat, T.bad_price);
  const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=? AND seller_id=?").bind(s.data.uid, user.id).first();
  await clearSession(env, user.id);
  if (!r) return send(env, chat, T.not_found);
  // a drop keeps the highest earlier price as "was"; a rise clears it
  const old = p < r.price ? Math.max(r.price, r.old_price || 0) : null;
  await env.DB.prepare("UPDATE listings SET price=?, old_price=? WHERE uid=?").bind(p, old, r.uid).run();
  if (r.status === "approved") await updateChannelPost(env, r.uid);
  let msg = T.price_updated.replace("{p}", Math.round(p).toLocaleString("en-US"));
  if (old && r.status === "approved") {
    const fresh = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(r.uid).first();
    const n = await matchAndNotify(env, [toPublic(fresh, env.WORKER_URL)], user.id);
    if (n) msg += T.price_drop_note;
  }
  return send(env, chat, msg, mainMenu(env, T));
}

// ---------------- /insights (admin) ----------------
export async function insights(env, chat) {
  const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 19).replace("T", " ");
  const top = (await env.DB.prepare("SELECT q, COUNT(*) n, ROUND(AVG(results)) r FROM searches WHERE ts>=? GROUP BY q ORDER BY n DESC LIMIT 12").bind(since).all()).results;
  const zero = (await env.DB.prepare("SELECT q, COUNT(*) n FROM searches WHERE ts>=? AND results=0 GROUP BY q ORDER BY n DESC LIMIT 12").bind(since).all()).results;
  const tot = (await env.DB.prepare("SELECT COUNT(*) n FROM searches WHERE ts>=?").bind(since).first()).n;
  const alerts = (await env.DB.prepare("SELECT COUNT(*) n, COUNT(DISTINCT user_id) u FROM alerts WHERE active=1").first());
  const hits = (await env.DB.prepare("SELECT COUNT(*) n FROM alert_hits WHERE ts>=?").bind(new Date(Date.now() - 7 * 864e5).toISOString()).first()).n;
  const live = (await env.DB.prepare("SELECT COUNT(*) n, SUM(views) v FROM listings WHERE status='approved'").first());
  const reps = (await env.DB.prepare("SELECT reason, COUNT(*) n FROM reports WHERE ts>=? GROUP BY reason").bind(since).all()).results;
  const fmt = (rows, f) => rows.length ? rows.map(f).join("\n") : "—";
  const txt = `📊 Insights (last 7 days)\n\n🔎 ${tot} searches. Top:\n${fmt(top, (r) => `• ${r.q} — ${r.n}× (≈${r.r} results)`)}\n\n` +
    `🚫 Searched but NOT found:\n${fmt(zero, (r) => `• ${r.q} — ${r.n}×`)}\n\n` +
    `🔔 Alerts: ${alerts.n} active (${alerts.u} people), ${hits} sent this week\n` +
    `🛍 Seller listings live: ${live.n} (${live.v || 0} views)\n` +
    `🚩 Reports: ${fmt(reps, (r) => `${r.reason} ${r.n}`).replace(/\n/g, ", ")}`;
  return send(env, chat, txt);
}
