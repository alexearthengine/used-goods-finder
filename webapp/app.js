(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  const inTg = !!(tg && tg.initData !== undefined && tg.platform && tg.platform !== "unknown");
  if (inTg) {
    document.documentElement.classList.add("tg");
    tg.ready();
    tg.expand();
  }
  const haptic = (t = "light") => { try { inTg && tg.HapticFeedback.impactOccurred(t); } catch (e) {} };

  // ---- language: saved choice > Telegram language > English
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
  };
  const tgLang = inTg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code;
  let lang = store.get("lang") || (tgLang === "am" ? "am" : "en");
  let T = I18N[lang];

  const CAT_IDS = ["all", "phones", "electronics", "computers", "appliances", "furniture", "kids", "fashion", "other"];
  const PAGE = 30;
  const $ = (id) => document.getElementById(id);
  const el = { q: $("q"), cats: $("cats"), area: $("area"), sort: $("sort"), pmin: $("pmin"), pmax: $("pmax"),
    discOnly: $("discOnly"), grid: $("grid"), count: $("count"), meta: $("meta"), empty: $("empty"),
    sentinel: $("sentinel"), more: $("more"), toggleMore: $("toggleMore") };
  const state = { cat: "all", list: [], shown: 0, all: [], data: null };

  const fmt = (n) => n == null ? "" : n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const ago = (d) => {
    const ms = Date.now() - new Date(d.replace(" ", "T") + "Z").getTime();
    const h = Math.floor(ms / 36e5);
    if (h < 1) return T.ago.now;
    if (h < 24) return T.ago.h(h);
    const days = Math.floor(h / 24);
    return days === 1 ? T.ago.y : T.ago.d(days);
  };
  const subLabel = (s) => T.sub[s] || s;
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ");

  function applyLang() {
    T = I18N[lang];
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-i18n]").forEach((n) => { n.textContent = T[n.dataset.i18n]; });
    document.querySelectorAll("[data-i18n-ph]").forEach((n) => { n.placeholder = T[n.dataset.i18nPh]; });
    [...el.sort.options].forEach((o) => { o.textContent = T.sort[o.value]; });
    $("langTxt").textContent = T.langBtn;
    $("lang").title = T.langTitle;
    if (state.data) {
      el.meta.textContent = T.meta(state.data.count, ago(state.data.built_utc + ":00"));
      buildCats();
      apply();
      if (current) open(current, true);
    }
  }

  // channel listings (static, rebuilt hourly) + seller listings (live from the bot's API)
  const API = "https://used-goods-bot.alexander-d71.workers.dev/api/listings";
  const ALERT_API = "https://used-goods-bot.alexander-d71.workers.dev/api/alerts";
  Promise.all([
    fetch("data/listings.json", { cache: "no-cache" }).then((r) => r.json()),
    fetch(API).then((r) => r.json()).catch(() => ({ listings: [] })),
  ])
    .then(([data, live]) => {
      const seen = new Set(live.listings.map((x) => String(x.id)));
      data.listings = live.listings.concat(data.listings.filter((x) => !seen.has(String(x.id))));
      data.count = data.listings.length;
      state.data = data;
      // search matches both languages of the sub-category
      state.all = data.listings.map((x) => ({ ...x,
        _s: norm([x.item, x.area, x.sub, I18N.am.sub[x.sub], x.code].join(" ")) }));
      buildAreas();
      applyLang();
      // deep link: #item-<id> (browser) or startapp=item-<id> (Telegram)
      // ?item=<id> comes from alert messages (Telegram uses the URL hash for its own data)
      const qItem = new URLSearchParams(location.search).get("item");
      const start = (qItem && "item-" + qItem) || (inTg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || location.hash.slice(1);
      const m = /^item-(u?\d+)$/.exec(start || "");
      if (m) { const x = state.all.find((y) => String(y.id) === m[1]); if (x) open(x); }
    })
    .catch(() => { el.meta.textContent = T.loadFail; });

  function buildCats() {
    const counts = {};
    state.all.forEach((x) => (counts[x.cat] = (counts[x.cat] || 0) + 1));
    counts.all = state.all.length;
    el.cats.innerHTML = CAT_IDS.filter((id) => counts[id])
      .map((id) => `<button class="chip" type="button" data-cat="${id}" aria-pressed="${id === state.cat}">${T.cats[id]}<small>${counts[id]}</small></button>`)
      .join("");
  }

  function buildAreas() {
    const c = {};
    state.all.forEach((x) => { if (x.area) c[x.area] = (c[x.area] || 0) + 1; });
    Object.entries(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .forEach(([a, n]) => el.area.insertAdjacentHTML("beforeend", `<option value="${esc(a)}">${esc(a)} (${n})</option>`));
  }

  function apply() {
    const q = norm(el.q.value).trim();
    const terms = q ? q.split(" ") : [];
    const area = el.area.value;
    const min = parseFloat(el.pmin.value), max = parseFloat(el.pmax.value);
    const disc = el.discOnly.checked;
    if (el.sort.value === "near" && !state.me) { locate(); return; }
    let list = state.all.filter((x) =>
      (state.cat === "all" || x.cat === state.cat) &&
      (!area || x.area === area) &&
      (!terms.length || terms.every((t) => x._s.includes(t))) &&
      (isNaN(min) || (x.price ?? -1) >= min) &&
      (isNaN(max) || (x.price != null && x.price <= max)) &&
      (!disc || x.discount_pct || x.old_price));
    const by = {
      new: (a, b) => b.date.localeCompare(a.date),
      price_asc: (a, b) => (a.price ?? 9e15) - (b.price ?? 9e15),
      price_desc: (a, b) => (b.price ?? -1) - (a.price ?? -1),
      disc: (a, b) => (b.discount_pct || 0) - (a.discount_pct || 0) || b.date.localeCompare(a.date),
      views: (a, b) => (b.views || 0) - (a.views || 0),
      near: (a, b) => (a._d ?? 1e9) - (b._d ?? 1e9) || b.date.localeCompare(a.date),
    }[el.sort.value];
    list.sort(by);
    state.list = list;
    state.shown = 0;
    el.grid.innerHTML = "";
    el.count.textContent = T.count(list.length);
    el.empty.hidden = list.length > 0;
    updateBell();
    more();
  }

  // ---- price alert for the current search (category / words / max price)
  const bell = $("bell");
  const alertQuery = () => ({ cat: state.cat === "all" ? null : state.cat, q: el.q.value.trim(),
    max: parseFloat(el.pmax.value) > 0 ? parseFloat(el.pmax.value) : null });
  const saved = new Set();
  function updateBell() {
    const a = alertQuery();
    const key = JSON.stringify(a);
    bell.hidden = !(a.cat || a.q || a.max);
    bell.classList.toggle("done", saved.has(key));
    bell.querySelector("span").textContent = saved.has(key) ? T.bellDone : T.bell;
  }
  let toastT;
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3500);
  }
  bell.onclick = async () => {
    const a = alertQuery();
    const key = JSON.stringify(a);
    if (saved.has(key)) return;
    if (!(inTg && tg.initData)) { toast(T.alertOpenTg); return; }
    haptic("medium");
    bell.disabled = true;
    try {
      const r = await fetch(ALERT_API, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: tg.initData, lang, ...a }) });
      const j = await r.json();
      if (j.ok) { saved.add(key); toast(T.alertSaved); try { tg.HapticFeedback.notificationOccurred("success"); } catch (e) {} }
      else toast(j.error === "limit" ? T.alertLimit : T.alertFail);
    } catch (e) { toast(T.alertFail); }
    bell.disabled = false;
    updateBell();
  };

  // ---- location: distance sort (only listings with a GPS point get a distance)
  const km = (a, b) => {
    const R = 6371, r = Math.PI / 180, dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  function setMe(lat, lon) {
    state.me = [lat, lon];
    state.all.forEach((x) => { x._d = x.loc ? km(state.me, x.loc) : null; });
    apply();
  }
  function locate() {
    el.count.textContent = T.locating;
    const fail = () => { el.count.textContent = T.locFail; el.sort.value = "new"; setTimeout(apply, 1200); };
    const lm = inTg && tg.LocationManager;
    if (lm && tg.isVersionAtLeast && tg.isVersionAtLeast("8.0")) {
      lm.init(() => {
        if (!lm.isLocationAvailable) return browserLoc(fail);
        lm.getLocation((l) => l ? setMe(l.latitude, l.longitude) : (lm.isAccessRequested && !lm.isAccessGranted ? (lm.openSettings(), fail()) : fail()));
      });
    } else browserLoc(fail);
  }
  function browserLoc(fail) {
    if (!navigator.geolocation) return fail();
    navigator.geolocation.getCurrentPosition((p) => setMe(p.coords.latitude, p.coords.longitude), fail, { timeout: 10000, maximumAge: 300000 });
  }

  const priceHtml = (x, sep = "") => x.price != null
    ? `${fmt(x.price)} ${T.birr}${sep}${x.old_price ? `<s>${fmt(x.old_price)}</s>` : ""}` : T.onRequest;

  function card(x, i) {
    const img = x.photos[0]
      ? `<img src="${x.photos[0]}" alt="" loading="lazy" decoding="async">`
      : `<span class="noimg">${T.noPhoto}</span>`;
    const badge = x.discount_pct ? `<span class="badge">−${x.discount_pct}%</span>` : "";
    const n = (x.photos.length > 1 ? `<span class="nphotos">${x.photos.length} 📷</span>` : "") +
      (x.source === "user" ? `<span class="tag-user">${T.direct}</span>` : "");
    return `<button class="card" type="button" data-i="${i}">
      <div class="ph">${img}${badge}${n}</div>
      <div class="cb"><span class="price">${priceHtml(x)}</span><span class="item">${esc(x.item)}</span>
      <span class="where">${x._d != null ? `📍${T.km(x._d)} · ` : ""}${esc(x.area || "—")} · ${ago(x.date)}</span></div></button>`;
  }

  function more() {
    const next = state.list.slice(state.shown, state.shown + PAGE);
    el.grid.insertAdjacentHTML("beforeend", next.map((x, k) => card(x, state.shown + k)).join(""));
    state.shown += next.length;
  }
  new IntersectionObserver((e) => { if (e[0].isIntersecting && state.shown < state.list.length) more(); }, { rootMargin: "600px" })
    .observe(el.sentinel);

  // ---- detail sheet
  const sheet = $("sheet"), bg = $("sheetBg"), car = $("carousel"), dots = $("dots");
  let current = null;
  function open(x, refresh = false) {
    current = x;
    if (!refresh) {
      car.innerHTML = x.photos.length ? x.photos.map((p) => `<img src="${p}" alt="">`).join("") : "";
      dots.innerHTML = x.photos.length > 1 ? x.photos.map((_, k) => `<i class="${k ? "" : "on"}"></i>`).join("") : "";
      car.scrollLeft = 0;
    }
    $("dPrice").innerHTML = priceHtml(x, " ") + (x.discount_pct ? `<span class="badge">−${x.discount_pct}%</span>` : "");
    $("dItem").textContent = x.item;
    const facts = [
      [T.f.area, x.area || "—"], [T.f.cat, subLabel(x.sub)], [T.f.posted, `${x.date.slice(0, 10)} (${ago(x.date)})`],
      [T.f.code, x.code || "—"],
    ];
    if (x.views) facts.push([T.f.views, fmt(x.views)]);
    if (x.source === "user") facts.push([T.f.seller, T.sellerDirect]);
    if (x.phones && x.phones.length) facts.push([T.f.phone, x.phones.join(", ")]);
    if (x.handle) facts.push([T.f.tg, "@" + x.handle]);
    if (x.repost) facts.push([T.f.note, T.reposted]);
    $("dFacts").innerHTML = facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
    const btns = [];
    if (x.phones && x.phones[0]) btns.push(`<a class="cta" href="tel:${esc(x.phones[0])}" data-act="call">${T.call}</a>`);
    if (x.handle) btns.push(`<a class="cta ${btns.length ? "alt" : ""}" href="https://t.me/${esc(x.handle)}" data-act="msg">${T.msg}</a>`);
    if (x.loc) btns.push(`<a class="cta alt" href="https://www.google.com/maps/search/?api=1&query=${x.loc[0]},${x.loc[1]}" data-act="map">${T.map}${x._d != null ? " · " + T.km(x._d) : ""}</a>`);
    $("dContact").innerHTML = btns.join("");
    if (refresh) return;
    sheet.hidden = bg.hidden = false;
    sheet.scrollTop = 0;
    document.body.style.overflow = "hidden";
    if (inTg) tg.BackButton.show();
    haptic();
  }
  function close() {
    sheet.hidden = bg.hidden = true;
    document.body.style.overflow = "";
    current = null;
    if (inTg) tg.BackButton.hide();
  }
  // t.me links must go through openTelegramLink inside Telegram; tel: links work natively
  function openTg(url) { if (inTg) tg.openTelegramLink(url); else window.open(url, "_blank", "noopener"); }
  $("dContact").addEventListener("click", (e) => {
    const a = e.target.closest("a"); if (!a) return;
    haptic("medium");
    if (a.dataset.act === "map") { e.preventDefault(); if (inTg) tg.openLink(a.href); else window.open(a.href, "_blank", "noopener"); }
    else if (a.dataset.act !== "call") { e.preventDefault(); openTg(a.href); }
  });
  car.addEventListener("scroll", () => {
    const k = Math.round(car.scrollLeft / car.clientWidth);
    [...dots.children].forEach((d, j) => d.classList.toggle("on", j === k));
  }, { passive: true });
  $("close").onclick = close;
  bg.onclick = close;
  if (inTg) tg.BackButton.onClick(close);
  // the bot answers in the language the user picked here
  $("sell").onclick = (e) => { e.preventDefault(); haptic("medium"); openTg(`https://t.me/UsedGoodsETBot?start=sell_${lang}`); };
  $("mine").onclick = (e) => { e.preventDefault(); haptic("medium"); openTg(`https://t.me/UsedGoodsETBot?start=mine_${lang}`); };
  $("lang").onclick = () => { lang = lang === "am" ? "en" : "am"; store.set("lang", lang); haptic("soft"); applyLang(); };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });

  // ---- events
  el.grid.addEventListener("click", (e) => { const c = e.target.closest(".card"); if (c) open(state.list[+c.dataset.i]); });
  el.cats.addEventListener("click", (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    state.cat = c.dataset.cat;
    [...el.cats.children].forEach((b) => b.setAttribute("aria-pressed", b === c));
    haptic("soft");
    apply();
    window.scrollTo({ top: 0 });
  });
  let t;
  el.q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(apply, 150); });
  el.q.addEventListener("keydown", (e) => { if (e.key === "Enter") el.q.blur(); });
  [el.area, el.sort, el.discOnly].forEach((x) => x.addEventListener("change", apply));
  [el.pmin, el.pmax].forEach((x) => x.addEventListener("input", () => { clearTimeout(t); t = setTimeout(apply, 250); }));
  el.toggleMore.onclick = () => {
    const open = el.more.hidden;
    el.more.hidden = !open;
    el.toggleMore.setAttribute("aria-expanded", open);
  };
  $("reset").onclick = () => {
    el.q.value = ""; el.area.value = ""; el.pmin.value = ""; el.pmax.value = ""; el.discOnly.checked = false;
    state.cat = "all"; apply(); buildCats();
  };

  applyLang();  // static labels before data arrives
})();
