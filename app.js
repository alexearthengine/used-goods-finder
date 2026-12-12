(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  const inTg = !!(tg && tg.initData !== undefined && tg.platform && tg.platform !== "unknown");
  if (inTg) {
    document.documentElement.classList.add("tg");
    tg.ready();
    tg.expand();
  }
  const ver = (v) => inTg && tg.isVersionAtLeast && tg.isVersionAtLeast(v);
  const haptic = (t = "light") => { try { inTg && tg.HapticFeedback.impactOccurred(t); } catch (e) {} };

  const WORKER = "https://used-goods-bot.alexander-d71.workers.dev";
  const BOT = "UsedGoodsETBot";

  // ---------------- storage ----------------
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
  };
  const tgLang = inTg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code;
  let lang = store.get("lang") || (tgLang === "am" ? "am" : "en");
  let T = I18N[lang];

  const CAT_IDS = ["all", "saved", "phones", "electronics", "computers", "appliances", "furniture", "kids", "fashion", "other"];
  const PAGE = 30;
  const $ = (id) => document.getElementById(id);
  const el = { q: $("q"), cats: $("cats"), area: $("area"), sort: $("sort"), pmin: $("pmin"), pmax: $("pmax"),
    discOnly: $("discOnly"), grid: $("grid"), count: $("count"), meta: $("meta"), empty: $("empty"),
    sentinel: $("sentinel"), more: $("more"), toggleMore: $("toggleMore") };
  const state = { cat: "all", list: [], shown: 0, all: [], data: null, view: "grid", hidden: new Set(),
    favs: new Set(JSON.parse(store.get("favs") || "[]")), recent: JSON.parse(store.get("recent") || "[]") };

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
  const byId = (id) => state.all.find((y) => String(y.id) === String(id));

  // ---------------- favourites (Telegram CloudStorage syncs across the user's devices) ----------------
  const cloud = ver("6.9") && tg.CloudStorage;
  if (cloud) cloud.getItem("favs", (err, v) => {
    if (err || !v) return;
    try { JSON.parse(v).forEach((id) => state.favs.add(String(id))); saveFavs(false); if (state.data) { buildCats(); if (state.cat === "saved") apply(); } } catch (e) {}
  });
  function saveFavs(remote = true) {
    const v = JSON.stringify([...state.favs].slice(-400));
    store.set("favs", v);
    if (remote && cloud) cloud.setItem("favs", v);
  }
  function toggleFav(id) {
    id = String(id);
    if (state.favs.has(id)) state.favs.delete(id); else state.favs.add(id);
    saveFavs();
    haptic("soft");
    buildCats();
    document.querySelectorAll(`.fav[data-id="${CSS.escape(id)}"]`).forEach((b) => b.classList.toggle("on", state.favs.has(id)));
    if (current && String(current.id) === id) renderSave();
    if (state.cat === "saved") apply();
  }

  // ---------------- areas: free-text area -> neighbourhood (approximate coordinates) ----------------
  let AREAS = [], ALIASES = [];
  function matchHood(area) {
    const s = norm(area);
    if (!s) return null;
    const a = ALIASES.find(([al]) => s.includes(al));
    return a ? a[1] : null;
  }
  const hoodName = (h) => (h ? (lang === "am" ? h.am : h.en) : T.otherAreas);

  // ---------------- search: words expand to EN / Amharic / Latin-typed groups ----------------
  const SYNMAP = new Map();
  (window.SYN || []).forEach((g) => g.forEach((w) => SYNMAP.set(w.toLowerCase(), g.map((x) => x.toLowerCase()))));
  const termMatch = (hay, t) => (SYNMAP.get(t) || [t]).some((w) => hay.includes(w));

  // ---------------- UI language ----------------
  function applyLang() {
    T = I18N[lang];
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-i18n]").forEach((n) => { if (typeof T[n.dataset.i18n] === "string") n.textContent = T[n.dataset.i18n]; });
    document.querySelectorAll("[data-i18n-ph]").forEach((n) => { n.placeholder = T[n.dataset.i18nPh]; });
    [...el.sort.options].forEach((o) => { o.textContent = T.sort[o.value]; });
    $("langTxt").textContent = T.langBtn;
    $("lang").title = T.langTitle;
    $("viewBtn").setAttribute("aria-label", state.view === "grid" ? T.mapView : T.listView);
    if (state.data) {
      el.meta.textContent = T.meta(state.all.length, ago(state.data.built_utc + ":00"));
      buildCats();
      buildAreas();
      apply();
      renderRecent();
      if (current) open(current, true);
    }
  }

  // ---------------- data ----------------
  skeleton();
  Promise.all([
    fetch("data/listings.json", { cache: "no-cache" }).then((r) => r.json()),
    fetch(WORKER + "/api/listings").then((r) => r.json()).catch(() => ({ listings: [] })),
    fetch("areas.json").then((r) => r.json()).catch(() => []),
    fetch(WORKER + "/api/hidden").then((r) => r.json()).catch(() => ({ ids: [] })),
  ])
    .then(([data, live, areas, hidden]) => {
      AREAS = areas;
      ALIASES = areas.flatMap((h) => h.aliases.map((a) => [a.toLowerCase(), h])).sort((a, b) => b[0].length - a[0].length);
      state.hidden = new Set(hidden.ids.map(String));
      const seen = new Set(live.listings.map((x) => String(x.id)));
      const all = live.listings.concat(data.listings.filter((x) => !seen.has(String(x.id))));
      state.all = all.filter((x) => !state.hidden.has(String(x.id))).map((x) => {
        const hood = matchHood(x.area);
        const exact = !!x.loc;
        const loc = x.loc || (hood ? [hood.lat, hood.lon] : null);
        return { ...x, hood, loc, approx: !exact, _s: norm([x.item, x.area, x.sub, I18N.am.sub[x.sub], x.code, hood && hood.en, hood && hood.am].join(" ")) };
      });
      state.data = data;
      applyLang();
      // ?item=<id> (alerts, share cards) or startapp=item-<id> or #item-<id>
      const qItem = new URLSearchParams(location.search).get("item");
      const start = (qItem && "item-" + qItem) || (inTg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || location.hash.slice(1);
      const m = /^item-(u?\d+)$/.exec(start || "");
      if (m) { const x = byId(m[1]); if (x) open(x); }
      homeScreenPrompt();
    })
    .catch(() => { el.meta.textContent = T.loadFail; el.grid.innerHTML = ""; });

  function skeleton() {
    el.grid.innerHTML = Array.from({ length: 6 }, () => `<div class="card sk"><div class="ph"></div><div class="cb"><i></i><i></i><i class="s"></i></div></div>`).join("");
  }

  function buildCats() {
    const counts = { all: state.all.length, saved: state.all.filter((x) => state.favs.has(String(x.id))).length };
    state.all.forEach((x) => (counts[x.cat] = (counts[x.cat] || 0) + 1));
    el.cats.innerHTML = CAT_IDS.filter((id) => counts[id] || id === "saved")
      .map((id) => `<button class="chip${id === "saved" ? " chip-saved" : ""}" type="button" data-cat="${id}" aria-pressed="${id === state.cat}">${id === "saved" ? "♥ " + T.saved : T.cats[id]}<small>${counts[id] || 0}</small></button>`)
      .join("");
  }

  function buildAreas() {
    const c = new Map();
    state.all.forEach((x) => { const k = x.hood ? x.hood.id : "_other"; c.set(k, (c.get(k) || 0) + 1); });
    const cur = el.area.value;
    const opts = [...c.entries()].filter(([k]) => k !== "_other")
      .map(([k, n]) => [k, hoodName(AREAS.find((h) => h.id === k)), n])
      .sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]));
    if (c.get("_other")) opts.push(["_other", T.otherAreas, c.get("_other")]);
    el.area.innerHTML = `<option value="">${T.allAreas}</option>` + opts.map(([k, name, n]) => `<option value="${k}">${esc(name)} (${n})</option>`).join("");
    el.area.value = cur;
  }

  // ---------------- filtering + rendering ----------------
  let logT;
  function apply() {
    const q = norm(el.q.value).trim();
    const terms = q ? q.split(" ") : [];
    const area = el.area.value;
    const min = parseFloat(el.pmin.value), max = parseFloat(el.pmax.value);
    const disc = el.discOnly.checked;
    if (el.sort.value === "near" && !state.me) { locate(); return; }
    const list = state.all.filter((x) =>
      (state.cat === "all" || (state.cat === "saved" ? state.favs.has(String(x.id)) : x.cat === state.cat)) &&
      (!area || (area === "_other" ? !x.hood : x.hood && x.hood.id === area)) &&
      (!terms.length || terms.every((t) => termMatch(x._s, t))) &&
      (isNaN(min) || (x.price ?? -1) >= min) &&
      (isNaN(max) || (x.price != null && x.price <= max)) &&
      (!disc || x.discount_pct || x.old_price));
    const dealScore = (x) => x.price_hint && x.price_hint.med ? x.price / x.price_hint.med : 9;
    const by = {
      new: (a, b) => b.date.localeCompare(a.date),
      price_asc: (a, b) => (a.price ?? 9e15) - (b.price ?? 9e15),
      price_desc: (a, b) => (b.price ?? -1) - (a.price ?? -1),
      disc: (a, b) => (b.discount_pct || 0) - (a.discount_pct || 0) || b.date.localeCompare(a.date),
      deal: (a, b) => dealScore(a) - dealScore(b) || b.date.localeCompare(a.date),
      views: (a, b) => (b.views || 0) - (a.views || 0),
      near: (a, b) => (a._d ?? 1e9) - (b._d ?? 1e9) || b.date.localeCompare(a.date),
    }[el.sort.value];
    list.sort(by);
    state.list = list;
    state.shown = 0;
    el.grid.innerHTML = "";
    el.count.textContent = T.count(list.length);
    el.empty.hidden = list.length > 0;
    $("emptyTxt").textContent = state.cat === "saved" && !list.length ? T.noSaved : T.empty;
    updateBell();
    renderRecent();
    if (state.view === "map") renderMap(); else more();
    // anonymous search log -> "what people look for but don't find"
    clearTimeout(logT);
    if (q.length >= 2) logT = setTimeout(() => {
      fetch(WORKER + "/api/search", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ q, cat: state.cat === "all" ? null : state.cat, results: list.length }) }).catch(() => {});
    }, 2500);
  }

  const priceHtml = (x, sep = "") => x.price != null
    ? `${fmt(x.price)} ${T.birr}${sep}${x.old_price ? `<s>${fmt(x.old_price)}</s>` : ""}` : T.onRequest;
  const dealPill = (x) => {
    const v = x.price_hint && x.price_hint.verdict;
    return v === "good" ? `<span class="deal good">${T.goodPrice}</span>` : v === "high" ? `<span class="deal high">${T.highPrice}</span>` : "";
  };
  const heart = (x) => `<span class="fav${state.favs.has(String(x.id)) ? " on" : ""}" data-id="${esc(x.id)}" role="button" aria-label="${T.save}"><svg viewBox="0 0 24 24"><path d="M12 21s-7.5-4.6-9.5-9.2C1 8.3 3.4 5 6.8 5c2 0 3.6 1.1 5.2 3 1.6-1.9 3.2-3 5.2-3 3.4 0 5.8 3.3 4.3 6.8C19.5 16.4 12 21 12 21z"/></svg></span>`;
  const place = (x) => esc(x.hood ? hoodName(x.hood) : x.area || "—");

  function card(x, i) {
    const img = x.photos[0]
      ? `<img src="${x.photos[0]}" alt="" loading="lazy" decoding="async">`
      : `<span class="noimg">${T.noPhoto}</span>`;
    const badge = x.discount_pct ? `<span class="badge">−${x.discount_pct}%</span>` : "";
    const n = (x.photos.length > 1 ? `<span class="nphotos">${x.photos.length} 📷</span>` : "") +
      (x.source === "user" ? `<span class="tag-user">${x.verified ? "✅ " : ""}${T.direct}</span>` : "");
    return `<div class="card" role="button" tabindex="0" data-i="${i}">
      <div class="ph">${img}${badge}${n}${heart(x)}</div>
      <div class="cb"><span class="price">${priceHtml(x)}</span>${dealPill(x)}<span class="item">${esc(x.item)}</span>
      <span class="where">${x._d != null ? `📍${x.approx ? "≈" : ""}${T.km(x._d)} · ` : ""}${place(x)} · ${ago(x.date)}</span></div></div>`;
  }

  function more() {
    const next = state.list.slice(state.shown, state.shown + PAGE);
    el.grid.insertAdjacentHTML("beforeend", next.map((x, k) => card(x, state.shown + k)).join(""));
    state.shown += next.length;
  }
  new IntersectionObserver((e) => { if (e[0].isIntersecting && state.view === "grid" && state.shown < state.list.length) more(); }, { rootMargin: "600px" })
    .observe(el.sentinel);

  // ---------------- recently viewed ----------------
  function pushRecent(id) {
    state.recent = [String(id), ...state.recent.filter((r) => r !== String(id))].slice(0, 12);
    store.set("recent", JSON.stringify(state.recent));
  }
  function renderRecent() {
    const filtersOn = el.q.value.trim() || state.cat !== "all" || el.area.value || el.pmin.value || el.pmax.value || el.discOnly.checked;
    const items = state.recent.map(byId).filter(Boolean);
    $("recent").hidden = !!filtersOn || state.view === "map" || items.length < 2;
    if ($("recent").hidden) return;
    $("recentRow").innerHTML = items.map((x) => `<button class="rc" type="button" data-id="${esc(x.id)}">
      ${x.photos[0] ? `<img src="${x.photos[0]}" alt="" loading="lazy">` : `<span class="noimg"></span>`}
      <b>${x.price != null ? fmt(x.price) : "—"}</b><small>${esc(x.item)}</small></button>`).join("");
  }
  $("recentRow").addEventListener("click", (e) => { const b = e.target.closest(".rc"); if (b) open(byId(b.dataset.id)); });

  // ---------------- location: distance for every item (exact for sellers, neighbourhood otherwise) ----------------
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
    const lm = ver("8.0") && tg.LocationManager;
    if (lm) {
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

  // ---------------- map view (Leaflet + OpenStreetMap, loaded on first use) ----------------
  let map, layer, leafletP;
  function loadLeaflet() {
    if (leafletP) return leafletP;
    leafletP = new Promise((res, rej) => {
      const css = document.createElement("link");
      css.rel = "stylesheet"; css.href = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css";
      document.head.appendChild(css);
      const s = document.createElement("script");
      s.src = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js";
      s.onload = res; s.onerror = rej;
      document.head.appendChild(s);
    });
    return leafletP;
  }
  async function renderMap() {
    await loadLeaflet();
    if (!map) {
      map = L.map("map", { zoomControl: true, attributionControl: true }).setView([9.01, 38.77], 12);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
      layer = L.layerGroup().addTo(map);
      $("map").addEventListener("click", (e) => { const b = e.target.closest(".pop-item"); if (b) open(byId(b.dataset.id)); });
    }
    setTimeout(() => map.invalidateSize(), 50);
    layer.clearLayers();
    const groups = new Map();
    state.list.forEach((x) => {
      if (!x.loc) return;
      const key = x.approx && x.hood ? "h:" + x.hood.id : `p:${x.loc[0].toFixed(3)},${x.loc[1].toFixed(3)}`;
      if (!groups.has(key)) groups.set(key, { loc: x.loc, items: [], approx: x.approx, name: x.hood ? hoodName(x.hood) : x.area });
      groups.get(key).items.push(x);
    });
    const pts = [];
    groups.forEach((g) => {
      const n = g.items.length;
      const icon = L.divIcon({ className: "", html: `<div class="pin${g.approx ? "" : " exact"}">${n}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
      const html = `<div class="pop"><b>${esc(g.name)}</b>${g.items.slice(0, 8).map((x) =>
        `<button class="pop-item" data-id="${esc(x.id)}">${x.photos[0] ? `<img src="${x.photos[0]}" alt="">` : ""}<span>${esc(x.item)}<br><b>${x.price != null ? fmt(x.price) + " " + T.birr : ""}</b></span></button>`).join("")}${n > 8 ? `<small>+${n - 8}</small>` : ""}</div>`;
      L.marker(g.loc, { icon }).bindPopup(html, { maxWidth: 260 }).addTo(layer);
      pts.push(g.loc);
    });
    if (state.me) L.circleMarker(state.me, { radius: 7, color: "#fff", weight: 2, fillColor: "#2481cc", fillOpacity: 1 }).addTo(layer);
    if (pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 14 });
  }
  $("viewBtn").onclick = () => {
    state.view = state.view === "grid" ? "map" : "grid";
    $("mapwrap").hidden = state.view !== "map";
    el.grid.hidden = state.view === "map";
    $("icMap").toggleAttribute("hidden", state.view === "map");
    $("icList").toggleAttribute("hidden", state.view !== "map");
    $("viewBtn").setAttribute("aria-label", state.view === "grid" ? T.mapView : T.listView);
    haptic("soft");
    apply();
  };

  // ---------------- price alert for the current search ----------------
  const bell = $("bell");
  const alertQuery = () => ({ cat: ["all", "saved"].includes(state.cat) ? null : state.cat, q: el.q.value.trim(),
    max: parseFloat(el.pmax.value) > 0 ? parseFloat(el.pmax.value) : null });
  const savedAlerts = new Set();
  function updateBell() {
    const a = alertQuery();
    const key = JSON.stringify(a);
    bell.hidden = !(a.cat || a.q || a.max);
    bell.classList.toggle("done", savedAlerts.has(key));
    bell.querySelector("span").textContent = savedAlerts.has(key) ? T.bellDone : T.bell;
  }
  let toastT;
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3500);
  }
  bell.onclick = async () => {
    const a = alertQuery();
    const key = JSON.stringify(a);
    if (savedAlerts.has(key)) return;
    if (!(inTg && tg.initData)) { toast(T.alertOpenTg); return; }
    haptic("medium");
    bell.disabled = true;
    try {
      const r = await fetch(WORKER + "/api/alerts", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: tg.initData, lang, ...a }) });
      const j = await r.json();
      if (j.ok) { savedAlerts.add(key); toast(T.alertSaved); try { tg.HapticFeedback.notificationOccurred("success"); } catch (e) {} }
      else toast(j.error === "limit" ? T.alertLimit : T.alertFail);
    } catch (e) { toast(T.alertFail); }
    bell.disabled = false;
    updateBell();
  };

  // ---------------- detail sheet ----------------
  const sheet = $("sheet"), bg = $("sheetBg"), car = $("carousel"), dots = $("dots");
  let current = null;
  const viewed = new Set();
  function renderSave() {
    const on = current && state.favs.has(String(current.id));
    $("dSave").classList.toggle("on", !!on);
    $("dSave").querySelector("span").textContent = on ? T.savedOn : T.save;
  }
  function open(x, refresh = false) {
    if (!x) return;
    current = x;
    if (!refresh) {
      car.innerHTML = x.photos.length ? x.photos.map((p, k) => `<img src="${p}" alt="" data-k="${k}">`).join("") : "";
      dots.innerHTML = x.photos.length > 1 ? x.photos.map((_, k) => `<i class="${k ? "" : "on"}"></i>`).join("") : "";
      car.scrollLeft = 0;
      pushRecent(x.id);
      if (String(x.id).startsWith("u") && !viewed.has(x.id)) {
        viewed.add(x.id);
        fetch(WORKER + "/api/view", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: x.id }) }).catch(() => {});
      }
    }
    $("dPrice").innerHTML = priceHtml(x, " ") + (x.discount_pct ? `<span class="badge">−${x.discount_pct}%</span>` : "") + dealPill(x);
    const h = x.price_hint;
    $("dHint").hidden = !h;
    if (h) $("dHint").textContent = "📊 " + T.usually(fmt(h.p25), fmt(h.p75), h.n);
    $("dItem").textContent = x.item;
    const areaTxt = x.hood ? `${x.area}${x.hood && norm(x.area) !== norm(hoodName(x.hood)) ? " · " + hoodName(x.hood) : ""}` : x.area || "—";
    const facts = [
      [T.f.area, areaTxt + (x._d != null ? ` · 📍${x.approx ? "≈" : ""}${T.km(x._d)}` : "")],
      [T.f.cat, subLabel(x.sub)], [T.f.posted, `${x.date.slice(0, 10)} (${ago(x.date)})`],
      [T.f.code, x.code || "—"],
    ];
    if (x.views) facts.push([T.f.views, fmt(x.views)]);
    if (x.source === "user") facts.push([T.f.seller, T.sellerDirect + (x.verified ? " · " + T.verified : "")]);
    if (x.phones && x.phones.length) facts.push([T.f.phone, x.phones.join(", ")]);
    if (x.handle) facts.push([T.f.tg, "@" + x.handle]);
    if (x.repost) facts.push([T.f.note, T.reposted]);
    $("dFacts").innerHTML = facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
    const btns = [];
    if (x.phones && x.phones[0]) btns.push(`<a class="cta" href="tel:${esc(x.phones[0])}" data-act="call">${T.call}</a>`);
    if (x.handle) btns.push(`<a class="cta ${btns.length ? "alt" : ""}" href="https://t.me/${esc(x.handle)}" data-act="msg">${T.msg}</a>`);
    if (x.loc) btns.push(`<a class="cta alt" href="https://www.google.com/maps/search/?api=1&query=${x.loc[0]},${x.loc[1]}" data-act="map">${T.map}${x._d != null ? " · " + (x.approx ? "≈" : "") + T.km(x._d) : ""}</a>`);
    $("dContact").innerHTML = btns.join("");
    renderSave();
    if (refresh) return;
    sheet.hidden = bg.hidden = false;
    sheet.scrollTop = 0;
    document.body.style.overflow = "hidden";
    syncBack();
    haptic();
  }
  function close() {
    sheet.hidden = bg.hidden = true;
    document.body.style.overflow = "";
    current = null;
    syncBack();
    renderRecent();
  }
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
  car.addEventListener("click", (e) => { const im = e.target.closest("img"); if (im && current) viewer(current.photos, +im.dataset.k); });
  $("close").onclick = close;
  bg.onclick = close;
  $("dSave").onclick = () => current && toggleFav(current.id);
  $("dShare").onclick = () => {
    if (!current) return;
    const link = `https://t.me/${BOT}?start=item_${current.id}`;
    const text = T.shareText(current.item, current.price != null ? fmt(current.price) + " " + T.birr : "");
    haptic("medium");
    if (inTg) tg.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`);
    else if (navigator.share) navigator.share({ title: current.item, text, url: link }).catch(() => {});
    else { navigator.clipboard && navigator.clipboard.writeText(link); toast(link); }
  };

  // ---------------- report: sold / scam / wrong ----------------
  const menu = $("reportMenu"), menuBg = $("menuBg");
  const menuOpen = (v) => { menu.hidden = menuBg.hidden = !v; syncBack(); };
  $("dReport").onclick = () => { haptic(); menuOpen(true); };
  $("menuCancel").onclick = menuBg.onclick = () => menuOpen(false);
  menu.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-reason]"); if (!b || !current) return;
    menuOpen(false);
    if (!(inTg && tg.initData)) { toast(T.reportFail); return; }
    try {
      const r = await fetch(WORKER + "/api/report", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: tg.initData, id: String(current.id), reason: b.dataset.reason }) });
      toast((await r.json()).ok ? T.reportThanks : T.reportFail);
    } catch (err) { toast(T.reportFail); }
  });

  // ---------------- full-screen photo viewer: pinch / double-tap zoom, swipe between photos ----------------
  const vw = $("viewer"), vImg = $("vImg"), vStage = $("vStage");
  let vPhotos = [], vk = 0, z = { s: 1, x: 0, y: 0 };
  const pts = new Map();
  let pinch0 = null, pan0 = null, lastTap = 0, swipeX = null;
  const applyZ = () => { vImg.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.s})`; };
  function viewer(photos, k) {
    vPhotos = photos; vk = k || 0; vw.hidden = false; showV(); syncBack(); haptic();
  }
  function showV() {
    z = { s: 1, x: 0, y: 0 }; applyZ();
    vImg.src = vPhotos[vk];
    $("vCount").textContent = vPhotos.length > 1 ? `${vk + 1} / ${vPhotos.length}` : "";
  }
  const closeV = () => { vw.hidden = true; syncBack(); };
  $("vClose").onclick = closeV;
  vStage.addEventListener("pointerdown", (e) => {
    vStage.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch0 = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: z.s };
    } else if (pts.size === 1) {
      pan0 = { x: e.clientX - z.x, y: e.clientY - z.y };
      swipeX = z.s === 1 ? e.clientX : null;
      const now = Date.now();
      if (now - lastTap < 300) { z = z.s > 1 ? { s: 1, x: 0, y: 0 } : { s: 2.5, x: 0, y: 0 }; applyZ(); swipeX = null; }
      lastTap = now;
    }
  });
  vStage.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 2 && pinch0) {
      const [a, b] = [...pts.values()];
      z.s = Math.min(5, Math.max(1, pinch0.s * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch0.d));
      if (z.s === 1) { z.x = 0; z.y = 0; }
      applyZ();
    } else if (pts.size === 1 && z.s > 1 && pan0) {
      z.x = e.clientX - pan0.x; z.y = e.clientY - pan0.y; applyZ();
    }
  });
  const endPtr = (e) => {
    if (pts.size === 1 && swipeX != null && z.s === 1 && vPhotos.length > 1) {
      const dx = e.clientX - swipeX;
      if (Math.abs(dx) > 60) { vk = (vk + (dx < 0 ? 1 : -1) + vPhotos.length) % vPhotos.length; showV(); haptic("soft"); }
    }
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch0 = null;
    if (pts.size === 1) { const [p] = [...pts.values()]; pan0 = { x: p[0] - z.x, y: p[1] - z.y }; }
    swipeX = null;
  };
  vStage.addEventListener("pointerup", endPtr);
  vStage.addEventListener("pointercancel", endPtr);

  // ---------------- Telegram back button follows the top-most layer ----------------
  function syncBack() {
    if (!inTg) return;
    const anyOpen = !vw.hidden || !menu.hidden || !sheet.hidden;
    if (anyOpen) tg.BackButton.show(); else tg.BackButton.hide();
  }
  function back() {
    if (!vw.hidden) return closeV();
    if (!menu.hidden) return menuOpen(false);
    if (!sheet.hidden) return close();
  }
  if (inTg) tg.BackButton.onClick(back);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") back(); });

  // ---------------- add to home screen (Telegram 8.0+), offered from the 3rd visit ----------------
  function homeScreenPrompt() {
    const visits = +(store.get("visits") || 0) + 1;
    store.set("visits", visits);
    if (!ver("8.0") || !tg.checkHomeScreenStatus || visits < 3 || store.get("a2hs") === "no") return;
    tg.checkHomeScreenStatus((status) => { if (status === "missed") $("a2hs").hidden = false; });
  }
  $("a2hsAdd").onclick = () => { $("a2hs").hidden = true; tg.addToHomeScreen(); };
  $("a2hsX").onclick = () => { $("a2hs").hidden = true; store.set("a2hs", "no"); };

  // ---------------- header actions ----------------
  $("sell").onclick = (e) => { e.preventDefault(); haptic("medium"); openTg(`https://t.me/${BOT}?start=sell_${lang}`); };
  $("mine").onclick = (e) => { e.preventDefault(); haptic("medium"); openTg(`https://t.me/${BOT}?start=mine_${lang}`); };
  $("lang").onclick = () => { lang = lang === "am" ? "en" : "am"; store.set("lang", lang); haptic("soft"); applyLang(); };

  // ---------------- events ----------------
  el.grid.addEventListener("click", (e) => {
    const f = e.target.closest(".fav");
    if (f) { e.stopPropagation(); toggleFav(f.dataset.id); return; }
    const c = e.target.closest(".card");
    if (c && c.dataset.i) open(state.list[+c.dataset.i]);
  });
  el.grid.addEventListener("keydown", (e) => { if (e.key === "Enter") { const c = e.target.closest(".card"); if (c) open(state.list[+c.dataset.i]); } });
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
    const o = el.more.hidden;
    el.more.hidden = !o;
    el.toggleMore.setAttribute("aria-expanded", o);
  };
  $("reset").onclick = () => {
    el.q.value = ""; el.area.value = ""; el.pmin.value = ""; el.pmax.value = ""; el.discOnly.checked = false;
    state.cat = "all"; apply(); buildCats();
  };

  applyLang();  // static labels before data arrives
})();
