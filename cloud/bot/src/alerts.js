// Price alerts: buyers save (category, keywords, max price); new listings that match are pushed to them.
// Sources: channel listings (cron reads the published listings.json) and seller listings (on approval).
import { S, CAT_IDS } from "./strings.js";
import { tg, send, ikb, langOf, langById, getSession, setSession, clearSession, parsePrice, mainMenu } from "./index.js";

const MAX_ALERTS = 10;
const MAX_HITS_PER_RUN = 5; // per alert, so a big batch doesn't flood anyone

// English <-> Amharic words people actually type; a term matches if any word of its group appears
const SYN = [["fridge", "refrigerator", "frij", "firij", "ፍሪጅ", "ማቀዝቀዣ"], ["sofa", "couch", "ሶፋ"], ["bed", "alga", "አልጋ"], ["mattress", "frash", "firash", "ፍራሽ"], ["tv", "television", "tivi", "ቲቪ", "ቴሌቪዥን"], ["phone", "mobile", "smartphone", "silk", "slk", "ስልክ"], ["laptop",  "ላፕቶፕ"], ["computer", "desktop", "komputer", "ኮምፒውተር", "ኮምፒተር"], ["table", "terepeza", "tarapeza", "ጠረጴዛ", "ጠረንጴዛ"], ["chair", "wenber", "wonber", "ወንበር"], ["wardrobe", "closet", "kumsatn", "kumsatin", "ቁምሳጥን"], ["carpet", "rug", "mintaf", "mentaf", "ምንጣፍ"], ["oven", "ኦቭን"], ["microwave", "ማይክሮዌቭ"], ["washing", "washer", "matebiya", "ማጠቢያ"], ["shoe", "shoes", "chama", "ጫማ"], ["bag", "suitcase", "borsa", "shanta", "ቦርሳ", "ሻንጣ"], ["bicycle", "bike", "biskilet", "ብስክሌት"], ["camera", "kamera", "ካሜራ"], ["shelf", "shelves", "mederderia", "መደርደሪያ"], ["toy", "toys", "ashangulit", "አሻንጉሊት"], ["printer", "ፕሪንተር"], ["speaker", "ስፒከር"], ["kitchen", "kichin", "ኪችን", "ኩሽና"], ["cabinet", "ካቢኔት", "ካብኔት"], ["hair", "wig", "ሄር", "ዊግ"], ["dressing", "ድሬሲንግ"], ["buffet", "bufe", "ቡፌ"], ["stove", "midija", "ምድጃ", "ስቶቭ"], ["router", "wifi", "ራውተር", "ዋይፋይ"], ["monitor", "display", "ዲስፕለይ", "ስክሪን"], ["baby", "kids", "child", "lijoch", "የልጆች", "ህፃን"], ["curtain", "megareja", "መጋረጃ"], ["iron", "kawya", "ካውያ"], ["blender", "ብሌንደር"], ["generator", "ጀነሬተር"], ["water", "wuha", "ውሃ"], ["coffee", "buna", "ቡና"]];
const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ");
const groupOf = (t) => SYN.find((g) => g.some((w) => w.toLowerCase() === t)) || [t];

export function matches(a, x) {
  if (a.cat && a.cat !== x.cat) return false;
  if (a.max_price != null && !(x.price != null && x.price <= a.max_price)) return false;
  const terms = norm(a.keywords).split(" ").filter(Boolean);
  if (!terms.length) return true;
  const hay = norm([x.item, x.area, x.sub, x.code].join(" "));
  return terms.every((t) => groupOf(t).some((w) => hay.includes(w.toLowerCase())));
}

function describe(a, T) {
  const L = [`🏷 ${a.cat ? T.cats[a.cat] : T.any_cat}`];
  if (a.keywords) L.push(`🔤 ${a.keywords}`);
  L.push(a.max_price != null ? `💰 ≤ ${Math.round(a.max_price).toLocaleString("en-US")} ${T.birr}` : `💰 ${T.any_price}`);
  return L.join("\n");
}

async function createAlert(env, userId, cat, keywords, maxPrice) {
  const n = (await env.DB.prepare("SELECT COUNT(*) n FROM alerts WHERE user_id=? AND active=1").bind(userId).first()).n;
  if (n >= MAX_ALERTS) return null;
  const r = await env.DB.prepare("INSERT INTO alerts(user_id,cat,keywords,max_price,created) VALUES(?,?,?,?,?) RETURNING *")
    .bind(userId, cat || null, (keywords || "").trim().slice(0, 80) || null, maxPrice ?? null, new Date().toISOString()).first();
  return r;
}

// ---------------- bot flow ----------------
export async function startAlert(env, user, chat, T) {
  await clearSession(env, user.id);
  await setSession(env, user.id, "ALERT_CAT", {});
  const rows = [[{ text: T.any_cat, callback_data: "acat:any" }]];
  for (let i = 0; i < CAT_IDS.length; i += 2) rows.push(CAT_IDS.slice(i, i + 2).map((c) => ({ text: T.cats[c], callback_data: "acat:" + c })));
  return send(env, chat, T.a1, ikb(rows));
}

export async function listAlerts(env, user, chat, T) {
  const rows = (await env.DB.prepare("SELECT * FROM alerts WHERE user_id=? AND active=1 ORDER BY id").bind(user.id).all()).results;
  if (!rows.length) return send(env, chat, T.alerts_none, ikb([[{ text: T.new_alert, callback_data: "anew" }]]));
  await send(env, chat, T.alerts_title);
  for (const a of rows) await send(env, chat, describe(a, T), ikb([[{ text: T.del_alert, callback_data: `adel:${a.id}` }]]));
  return send(env, chat, "➕", ikb([[{ text: T.new_alert, callback_data: "anew" }]]));
}

async function finish(env, user, chat, T, d) {
  await clearSession(env, user.id);
  const a = await createAlert(env, user.id, d.cat, d.keywords, d.max);
  if (!a) return send(env, chat, T.too_many_alerts);
  return send(env, chat, T.saved.replace("{desc}", describe(a, T)), mainMenu(env, T));
}

// returns true if handled
export async function onAlertText(env, user, chat, T, s, text) {
  const d = s.data;
  if (s.state === "ALERT_KW") {
    if (text.length > 80) { await send(env, chat, T.a2_long); return true; }
    d.keywords = text;
    await setSession(env, user.id, "ALERT_MAX", d);
    await send(env, chat, T.a3, ikb([[{ text: T.skip, callback_data: "amskip" }]]));
    return true;
  }
  if (s.state === "ALERT_MAX") {
    const p = parsePrice(text);
    if (!p) { await send(env, chat, T.bad_price); return true; }
    d.max = p;
    await finish(env, user, chat, T, d);
    return true;
  }
  return false;
}

// returns true if handled
export async function onAlertCallback(env, q, T, answer) {
  const user = q.from, chat = q.message.chat.id, data = q.data;
  if (data === "alerts") { await answer(); await clearSession(env, user.id); await listAlerts(env, user, chat, T); return true; }
  if (data === "anew") { await answer(); await startAlert(env, user, chat, T); return true; }
  let m;
  if ((m = /^adel:(\d+)$/.exec(data))) {
    await env.DB.prepare("UPDATE alerts SET active=0 WHERE id=? AND user_id=?").bind(+m[1], user.id).run();
    await answer(T.alert_deleted);
    await tg(env, "editMessageText", { chat_id: chat, message_id: q.message.message_id, text: q.message.text + "\n\n🗑 " + T.alert_deleted });
    return true;
  }
  if (!/^(acat:|askip$|amskip$)/.test(data)) return false;
  const s = await getSession(env, user.id);
  if (!s || !s.state.startsWith("ALERT_")) { await answer(); return true; }
  const d = s.data;
  if ((m = /^acat:(\w+)$/.exec(data)) && s.state === "ALERT_CAT") {
    d.cat = m[1] === "any" ? null : m[1];
    await answer();
    await tg(env, "editMessageText", { chat_id: chat, message_id: q.message.message_id, text: `🏷 ${d.cat ? T.cats[d.cat] : T.any_cat}` });
    await setSession(env, user.id, "ALERT_KW", d);
    await send(env, chat, T.a2, d.cat ? ikb([[{ text: T.skip, callback_data: "askip" }]]) : undefined);
    return true;
  }
  if (data === "askip" && s.state === "ALERT_KW") {
    await answer();
    if (!d.cat) { await send(env, chat, T.a2_need); return true; }
    d.keywords = null;
    await setSession(env, user.id, "ALERT_MAX", d);
    await send(env, chat, T.a3, ikb([[{ text: T.skip, callback_data: "amskip" }]]));
    return true;
  }
  if (data === "amskip" && s.state === "ALERT_MAX") {
    await answer();
    d.max = null;
    await finish(env, user, chat, T, d);
    return true;
  }
  await answer();
  return true;
}

// ---------------- create from the Mini App (signed initData) ----------------
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? new TextEncoder().encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data)));
}
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function verifyInitData(env, initData) {
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const dcs = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac("WebAppData", env.BOT_TOKEN);
  if (hex(await hmac(secret, dcs)) !== hash) return null;
  if (Date.now() / 1000 - +p.get("auth_date") > 86400) return null;
  try { return JSON.parse(p.get("user")); } catch { return null; }
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

export async function alertsApi(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const b = await req.json().catch(() => ({}));
  const user = await verifyInitData(env, b.initData || "");
  if (!user) return json({ error: "auth" }, 401);
  const cat = CAT_IDS.includes(b.cat) ? b.cat : null;
  const keywords = String(b.q || "").trim().slice(0, 80) || null;
  const max = Number(b.max) > 0 ? Number(b.max) : null;
  if (!cat && !keywords && max == null) return json({ error: "empty" }, 400);
  if (b.lang === "am" || b.lang === "en") await env.DB.prepare("INSERT INTO langs(user_id,lang) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET lang=excluded.lang").bind(user.id, b.lang).run();
  const a = await createAlert(env, user.id, cat, keywords, max);
  if (!a) return json({ error: "limit" }, 429);
  const T = await langById(env, user.id);
  await send(env, user.id, T.saved.replace("{desc}", describe(a, T)));
  return json({ ok: true, id: a.id });
}

// ---------------- matching + notifications ----------------
async function notify(env, a, x) {
  const T = await langById(env, a.user_id);
  const price = x.price != null ? `${Math.round(x.price).toLocaleString("en-US")} ${T.birr}` : "";
  const drop = x.old_price && x.old_price > x.price;
  const cap = `${drop ? T.hit_drop : T.hit}\n\n🛍 ${x.item}\n💰 ${price}${drop ? ` (${T.was} ${Math.round(x.old_price).toLocaleString("en-US")})` : ""}\n📍 ${x.area || "—"}\n\n${T.your_alert}:\n${describe(a, T)}`;
  const kb = ikb([[{ text: T.open_app, web_app: { url: `${env.APP_URL}?item=${x.id}` } }],
    [{ text: T.del_alert, callback_data: `adel:${a.id}` }]]);
  const photo = x.photos && x.photos[0] ? (x.photos[0].startsWith("http") ? x.photos[0] : env.APP_URL + x.photos[0]) : null;
  const r = photo ? await tg(env, "sendPhoto", { chat_id: a.user_id, photo, caption: cap, reply_markup: kb })
                  : await send(env, a.user_id, cap, kb);
  if (!r.ok && /blocked|deactivated|chat not found/i.test(r.description || "")) {
    await env.DB.prepare("UPDATE alerts SET active=0 WHERE user_id=?").bind(a.user_id).run();
  }
}

export async function matchAndNotify(env, listings, excludeUser = null) {
  if (!listings.length) return 0;
  const alerts = (await env.DB.prepare("SELECT * FROM alerts WHERE active=1").all()).results;
  let sent = 0;
  for (const a of alerts) {
    if (a.user_id === excludeUser) continue;
    let n = 0;
    for (const x of listings) {
      if (n >= MAX_HITS_PER_RUN || !matches(a, x)) continue;
      const ins = await env.DB.prepare("INSERT OR IGNORE INTO alert_hits(alert_id,listing_id,ts) VALUES(?,?,?)")
        .bind(a.id, `${x.id}@${Math.round(x.price || 0)}`, new Date().toISOString()).run();
      if (!ins.meta.changes) continue; // already notified
      await notify(env, a, x);
      n++; sent++;
    }
  }
  return sent;
}

// cron: new channel listings since the last check
export async function checkChannel(env) {
  const r = await fetch(`${env.APP_URL}data/listings.json?t=${Date.now()}`, { cf: { cacheTtl: 0 } });
  if (!r.ok) return;
  const data = await r.json();
  const chan = data.listings.filter((x) => typeof x.id === "number");
  const maxId = Math.max(0, ...chan.map((x) => x.id));
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k='last_channel_id'").first();
  const last = row ? +row.v : null;
  if (last !== null) {
    const fresh = chan.filter((x) => x.id > last).sort((a, b) => a.id - b.id);
    const sent = await matchAndNotify(env, fresh);
    if (fresh.length) console.log(`channel: ${fresh.length} new, ${sent} alerts sent`);
  }
  // first run only records the position (no flood of old items)
  if (last === null || maxId > last) {
    await env.DB.prepare("INSERT INTO meta(k,v) VALUES('last_channel_id',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(Math.max(maxId, last || 0))).run();
  }
}
