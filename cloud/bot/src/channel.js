// Your own channel (env.CHANNEL = "@name"; the bot must be an admin with "Post" + "Edit messages of others").
// Public teaser posts (photo, item, price, area); the button opens the item in the app, where the seller's
// contact, map, all photos and the price check are. Approved seller listings are posted there; the post is edited when the price changes and
// closed (SOLD / no longer available / expired) when the item goes away. Everything is a no-op until CHANNEL is set.
import { tg, send, ikb, nowUtc } from "./index.js";
import { S } from "./strings.js";

const MAX_AGE_DAYS = 30;
const am = S.am;
const birr = (n) => Math.round(n).toLocaleString("en-US");
const botLink = (env, start) => `https://t.me/${env.BOT_USERNAME}?start=${start}`;
// opens the Mini App directly (the bot has a Main Mini App); the app reads start_param "item-u12"
const appLink = (env, param) => `https://t.me/${env.BOT_USERNAME}?startapp${param ? "=" + param : ""}`;

export const channelOn = (env) => !!(env.CHANNEL && env.CHANNEL.trim());
export const channelUrl = (env) => `https://t.me/${env.CHANNEL.replace(/^@/, "")}`;

function channelCaption(r, closed) {
  const n = JSON.parse(r.photo_ids || "[]").length;
  const L = [];
  if (closed) L.push(closed, "");
  L.push(`🛍 ${r.item}`);
  L.push(`💰 ${birr(r.price)} ብር${r.old_price ? ` (ነበር ${birr(r.old_price)} · −${Math.round((1 - r.price / r.old_price) * 100)}%)` : ""}`);
  L.push(`📍 ${r.area}`);
  if (!closed) {
    L.push("", `👇 ስልክ፣ ካርታ${n > 1 ? ` እና ${n} ፎቶዎች` : ""} በመተግበሪያው${r.phone_verified ? " · ✅ የተረጋገጠ ስልክ" : ""}`);
    L.push(`Seller contact, map${n > 1 ? ` & ${n} photos` : ""} in the app${r.phone_verified ? " · ✅ verified phone" : ""}`);
  }
  L.push("", `#${(am.cats[r.cat] || r.cat).replace(/[^\p{L}\p{N}\s]/gu, "").trim().replace(/\s+/g, "_")} #U${r.uid}`);
  return L.join("\n");
}

const openButtons = (env, r) => ikb([
  [{ text: "📞 ዝርዝር እና ስልክ · Details & contact", url: appLink(env, `item-u${r.uid}`) }],
  [{ text: "🔔 ማንቂያ · Alert me", url: botLink(env, "alerts") }, { text: "➕ ይሽጡ · Sell", url: botLink(env, "sell") }],
]);

// on approval
export async function postToChannel(env, uid) {
  if (!channelOn(env)) return null;
  const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(uid).first();
  if (!r || r.channel_msg_id) return null;
  const photos = JSON.parse(r.photo_ids || "[]");
  const res = photos[0]
    ? await tg(env, "sendPhoto", { chat_id: env.CHANNEL, photo: photos[0], caption: channelCaption(r), reply_markup: openButtons(env, r) })
    : await tg(env, "sendMessage", { chat_id: env.CHANNEL, text: channelCaption(r), reply_markup: openButtons(env, r) });
  if (!res.ok) { console.error("channel post failed", JSON.stringify(res)); return null; }
  await env.DB.prepare("UPDATE listings SET channel_msg_id=? WHERE uid=?").bind(res.result.message_id, uid).run();
  return res.result.message_id;
}

// price change (closed=null) or close the post (closed = label)
export async function updateChannelPost(env, uid, closed = null) {
  if (!channelOn(env)) return;
  const r = await env.DB.prepare("SELECT * FROM listings WHERE uid=?").bind(uid).first();
  if (!r || !r.channel_msg_id || r.channel_closed) return;
  const photos = JSON.parse(r.photo_ids || "[]");
  const body = { chat_id: env.CHANNEL, message_id: r.channel_msg_id, reply_markup: closed ? ikb([]) : openButtons(env, r) };
  const res = photos[0]
    ? await tg(env, "editMessageCaption", { ...body, caption: channelCaption(r, closed) })
    : await tg(env, "editMessageText", { ...body, text: channelCaption(r, closed) });
  if (!res.ok && !/not modified/.test(res.description || "")) console.error("channel edit failed", JSON.stringify(res));
  if (closed) await env.DB.prepare("UPDATE listings SET channel_closed=1 WHERE uid=?").bind(uid).run();
}

export const CLOSED = {
  sold: "✅ ተሽጧል · SOLD",
  gone: "❌ ከአሁን በኋላ አይገኝም · No longer available",
  expired: "⌛ ጊዜው አልፏል · Expired",
};

// cron: close channel posts of listings older than 30 days (unless renewed)
export async function expireChannelPosts(env) {
  if (!channelOn(env)) return;
  const cutoff = new Date(Date.now() - MAX_AGE_DAYS * 864e5).toISOString().slice(0, 19).replace("T", " ");
  const rows = (await env.DB.prepare(
    "SELECT uid FROM listings WHERE status='approved' AND channel_msg_id IS NOT NULL AND IFNULL(channel_closed,0)=0 AND date_utc<? LIMIT 20")
    .bind(cutoff).all()).results;
  for (const r of rows) await updateChannelPost(env, r.uid, CLOSED.expired);
}

// /channelsetup (admin): pinned welcome post with buttons
export async function channelSetup(env, chat) {
  if (!channelOn(env)) return send(env, chat, "Set CHANNEL in wrangler.toml first (e.g. CHANNEL = \"@UsedGoodsET\"), deploy, and make the bot an admin of the channel.");
  const text = [
    "👋 እንኳን ደህና መጡ!",
    "በአዲስ አበባ ያገለገሉ እቃዎችን ይግዙ እና ይሽጡ።",
    "",
    "🛍 ሁሉንም እቃዎች ይመልከቱ፤ ፍለጋ፣ ካርታ፣ «ጥሩ ዋጋ» ምልክት",
    "➕ የሚሸጥ እቃ አለዎት? በ2 ደቂቃ ይለጥፉ፤ እዚህም ይወጣል",
    "🔔 የሚፈልጉት እቃ ሲገባ ማንቂያ ያግኙ",
    "",
    "Buy & sell used items in Addis: browse, post your item, get price alerts.",
  ].join("\n");
  const res = await tg(env, "sendMessage", { chat_id: env.CHANNEL, text, reply_markup: ikb([
    [{ text: "🛍 እቃዎችን ይመልከቱ · Browse", url: appLink(env) }],
    [{ text: "➕ ይሽጡ · Sell", url: botLink(env, "sell") }, { text: "🔔 ማንቂያ · Alerts", url: botLink(env, "alerts") }],
  ]) });
  if (!res.ok) return send(env, chat, "Could not post to the channel: " + (res.description || "error") + "\nIs the bot an admin there?");
  await tg(env, "pinChatMessage", { chat_id: env.CHANNEL, message_id: res.result.message_id, disable_notification: true });
  return send(env, chat, `✅ Welcome post published and pinned in ${env.CHANNEL} (${nowUtc()} UTC).`);
}
