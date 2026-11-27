// ==UserScript==
// @name         Kellybrated for Kalshi
// @namespace    https://github.com/DanielBerd/kellybrated
// @version      1.0.0
// @description  Shows the Kelly-optimal bet size in a small panel on Kalshi market pages.
// @author       Daniel & Claude
// @match        https://kalshi.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @connect      api.elections.kalshi.com
// @noframes
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/DanielBerd/kellybrated/main/user-script/kellybrated-kalshi.user.js
// @updateURL    https://raw.githubusercontent.com/DanielBerd/kellybrated/main/user-script/kellybrated-kalshi.user.js
// ==/UserScript==

(() => {
  "use strict";
  const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";
  const BALANCE_KEY = "kellybrated:kalshi:balance";
  const COLLAPSED_KEY = "kellybrated:kalshi:collapsed";
  const KELLY_KEY = "kellybrated:kalshi:kellyFactor";
  const HELD_KEY = (t) => "kellybrated:kalshi:held:" + t;
  // Kalshi's taker fee per contract: 0.07 × price × (1 − price), rounded up to
  // the cent per order. Some series use a lower multiplier; 0.07 is the general rate.
  const FEE_RATE = 0.07;

  const $ = (id) => document.getElementById(id);
  const usd = (x) => "$" + x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (x) => (100 * x).toFixed(1) + "%";

  // Kalshi's API is on a different host than kalshi.com. GM_xmlhttpRequest is
  // exempt from CORS (it needs the @grant/@connect lines above); plain fetch is
  // the fallback for managers that don't provide it.
  const gmRequest = typeof GM_xmlhttpRequest === "function" ? GM_xmlhttpRequest
    : (typeof GM !== "undefined" && GM && GM.xmlHttpRequest) ? GM.xmlHttpRequest : null;
  const errorText = (body, status) =>
    (body && (body.message || (body.error && body.error.message) || body.error)) || "HTTP " + status;
  function j(url) {
    if (!gmRequest) {
      return fetch(url).then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(errorText(body, res.status));
        return body;
      });
    }
    return new Promise((resolve, reject) => gmRequest({
      method: "GET", url, headers: { Accept: "application/json" },
      onload: (r) => {
        let body = null;
        try { body = JSON.parse(r.responseText); } catch (e) { /* not JSON */ }
        if (r.status >= 200 && r.status < 300) resolve(body);
        else reject(new Error(errorText(body, r.status)));
      },
      onerror: () => reject(new Error("network error")),
      ontimeout: () => reject(new Error("timed out")),
    }));
  }
  const tryJ = (url) => j(url).catch(() => null);

  // ---------- market fields ----------
  // Prices come as integer cents (yes_bid: 42) or, in newer responses, dollar
  // strings (yes_bid_dollars: "0.4200"); accept either and return dollars.
  function px(m, field) {
    const d = m[field + "_dollars"];
    if (d != null && d !== "") return parseFloat(d);
    return m[field] == null ? NaN : m[field] / 100;
  }
  // The market's YES probability: bid/ask midpoint, else last trade.
  function yesProb(m) {
    const bid = px(m, "yes_bid"), ask = px(m, "yes_ask");
    if (bid > 0 && ask > 0 && ask >= bid) return (bid + ask) / 2;
    const last = px(m, "last_price");
    return last > 0 ? last : bid > 0 ? bid : ask;
  }
  const isOpen = (m) => !/^(closed|settled|finalized|determined|inactive)$/i.test(m.status || "");
  const optionName = (m) => m.yes_sub_title || m.subtitle || m.title || m.ticker;
  // Expected resolution if Kalshi gives one, else when trading closes.
  const closeDays = (m) => (Date.parse(m.expected_expiration_time || m.close_time) - Date.now()) / 86400000;

  // ---------- order book + fees (same maths as kalshi-mini.html) ----------
  // Kalshi's book lists only BIDS for each side: in a binary market a bid for NO
  // at p is an offer to sell YES at 1 − p. So the contracts you can buy on one
  // side are the other side's bids, price-flipped.
  const feePer = (p) => FEE_RATE * p * (1 - p);
  const unitCost = (p) => p + feePer(p);
  function buyLevels(book, side) {
    const other = side === "YES" ? "no" : "yes";
    const dollars = book[other + "_dollars"];
    const rows = dollars || book[other] || [];
    const levels = rows
      .map(([p, q]) => ({ price: 1 - (dollars ? parseFloat(p) : p / 100), size: parseFloat(q) }))
      .filter((l) => l.price > 0 && l.price < 1 && l.size > 0)
      .sort((a, b) => a.price - b.price);
    return { levels, notional: levels.reduce((s, l) => s + unitCost(l.price) * l.size, 0) };
  }
  // Spend `budget` dollars, fees included, buying up the ascending `levels`.
  function walkAsks(levels, budget) {
    let remaining = budget, shares = 0, fees = 0, fillPrice = levels[0] ? levels[0].price : null;
    for (const lvl of levels) {
      if (remaining <= 0) break;
      const n = Math.min(lvl.size, remaining / unitCost(lvl.price));
      shares += n; fees += n * feePer(lvl.price); remaining -= n * unitCost(lvl.price);
      fillPrice = lvl.price;
    }
    return { shares, fees, fillPrice };
  }
  function maximize(f, lo, hi, iters = 100) {
    const phi = (Math.sqrt(5) - 1) / 2;
    let a = lo, b = hi, c = b - phi * (b - a), d = a + phi * (b - a), fc = f(c), fd = f(d);
    for (let i = 0; i < iters; i++) {
      if (fc > fd) { b = d; d = c; fd = fc; c = b - phi * (b - a); fc = f(c); }
      else         { a = c; c = d; fc = fd; d = a + phi * (b - a); fd = f(d); }
    }
    return (a + b) / 2;
  }

  // ---------- page URL -> market ----------
  // Market pages look like /markets/<series>/<slug>/<event-ticker>. Every Kalshi
  // market is binary; an event groups mutually exclusive markets, one per
  // option. Each path segment (most specific first) is tried as a market
  // ticker, then an event, then a series with exactly one open event.
  function tickerCandidates(pathname) {
    const parts = pathname.split(/[?#]/)[0].split("/").filter(Boolean);
    if (!/^(markets|events)$/i.test(parts[0] || "")) return [];
    return parts.slice(1).reverse().map((p) => p.toUpperCase());
  }
  async function eventOptions(eventTicker) {
    const r = await tryJ(`${KALSHI}/events/${encodeURIComponent(eventTicker)}?with_nested_markets=true`);
    if (!r) return null;
    return ((r.event && r.event.markets) || r.markets || []).filter(isOpen);
  }
  // -> { market, options }: `options` lists every open market of the event
  async function resolveLink(pathname) {
    for (const t of tickerCandidates(pathname)) {
      const r = await tryJ(`${KALSHI}/markets/${encodeURIComponent(t)}`);
      if (r && r.market) return { market: r.market, options: (await eventOptions(r.market.event_ticker)) || [] };
      const options = await eventOptions(t);
      if (options && options.length) return { market: options.length === 1 ? options[0] : null, options };
      const s = await tryJ(`${KALSHI}/events?series_ticker=${encodeURIComponent(t)}&status=open&with_nested_markets=true`);
      const evs = (s && s.events) || [];
      if (evs.length === 1) {
        const opts = (evs[0].markets || []).filter(isOpen);
        if (opts.length) return { market: opts.length === 1 ? opts[0] : null, options: opts };
      }
    }
    return { market: null, options: [] };
  }

  // ---------- theming (follow Kalshi's theme live) ----------
  const darkMode = () => {
    const html = document.documentElement;
    if (html.classList.contains("dark") || html.dataset.theme === "dark") return true;
    if (html.classList.contains("light") || html.dataset.theme === "light") return false;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  };
  function applyTheme() {
    const box = $("kelly-panel");
    if (!box) return;
    const dark = darkMode();
    box.style.background = dark ? "#1f2937" : "#fff";
    box.style.color = dark ? "#e5e7eb" : "#111";
    box.style.borderColor = dark ? "#4b5563" : "#bbb";
    for (const el of box.querySelectorAll(".kelly-input")) {
      el.style.background = dark ? "#111827" : "#fff";
      el.style.borderColor = dark ? "#4b5563" : "#999";
      el.style.color = "inherit";
    }
    const out = $("kelly-out");
    if (out) out.style.borderTopColor = dark ? "#4b5563" : "#ccc";
  }
  new MutationObserver(applyTheme)
    .observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });

  // ---------- sliders with click-to-type values ----------
  let probPct = null;  // user's probability estimate in %, one decimal
  let kellyPct = 50;   // Kelly factor in %

  function renderVals() {
    const p = $("kelly-prob-val"), k = $("kelly-factor-val");
    if (p) p.textContent = (probPct != null ? String(+probPct.toFixed(1)) : "—") + "%";
    if (k) k.textContent = String(Math.round(kellyPct)) + "%";
  }
  function setProb(v, fromSlider) {
    if (!(isFinite(v) && v >= 0 && v <= 100)) { renderVals(); return; }
    probPct = Math.min(Math.max(Math.round(v * 10) / 10, 0), 100);
    if (!fromSlider && $("kelly-prob")) $("kelly-prob").value = probPct;
    renderVals();
  }
  function setKelly(v, fromSlider) {
    if (!isFinite(v)) { renderVals(); return; }
    kellyPct = Math.min(Math.max(Math.round(v), 0), 100);
    if (!fromSlider && $("kelly-factor")) $("kelly-factor").value = kellyPct;
    try { localStorage.setItem(KELLY_KEY, String(kellyPct)); } catch (e) {}
    renderVals();
  }
  function attachEditable(spanId, getVal, commit) {
    $(spanId).addEventListener("click", () => {
      const span = $(spanId);
      if (span.querySelector("input")) return;
      const inp = document.createElement("input");
      inp.type = "number"; inp.step = "any"; inp.className = "kelly-input";
      inp.style.cssText = "width:64px;font:inherit;padding:0 4px;border:1px solid;border-radius:4px;";
      inp.value = getVal();
      span.textContent = "";
      span.appendChild(inp);
      applyTheme();
      inp.focus(); inp.select();
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") inp.blur(); });
      inp.addEventListener("blur", () => commit(parseFloat(inp.value)), { once: true });
    });
  }

  // ---------- panel ----------
  let schedule = () => {};
  function buildPanel() {
    const box = document.createElement("div");
    box.id = "kelly-panel";
    box.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:99999;width:280px;" +
      "font:13px/1.4 system-ui,sans-serif;border:1px solid;border-radius:10px;" +
      "box-shadow:0 4px 16px rgba(0,0,0,.25);overflow:hidden;";
    const valCss = "cursor:pointer;font-weight:bold;text-decoration:underline dotted;";
    const inpCss = "width:100%;box-sizing:border-box;font:inherit;padding:2px 4px;border:1px solid;border-radius:4px;margin:2px 0 6px;";
    box.innerHTML = `
      <div id="kelly-head" style="display:flex;align-items:center;gap:6px;padding:6px 10px;cursor:pointer;
           background:#2a9d8f;color:#fff;font-weight:bold;">
        <span style="flex:1">Kellybrated</span>
        <span id="kelly-toggle">–</span>
      </div>
      <div id="kelly-body" style="padding:8px 10px;">
        <label for="kelly-option" id="kelly-option-label" style="display:none;">Option
          <select id="kelly-option" class="kelly-input" style="${inpCss}"></select></label>
        <label for="kelly-balance" style="display:block;">Available cash (USD)
          <span title="Kalshi's balance needs a logged-in API key, so enter it by hand. It's remembered." style="cursor:help;">ⓘ</span></label>
        <input id="kelly-balance" type="number" class="kelly-input" min="0" step="any" style="${inpCss}">
        <label for="kelly-held" style="display:block;">Contracts you already hold
          <span title="Also needs a login on Kalshi's side, so it's manual. Remembered per market." style="cursor:help;">ⓘ</span></label>
        <div style="display:flex;gap:6px;">
          <input id="kelly-held" type="number" class="kelly-input" min="0" step="1" placeholder="0" style="${inpCss}">
          <select id="kelly-held-side" class="kelly-input" style="${inpCss}width:5em;"><option>YES</option><option>NO</option></select>
        </div>
        <label for="kelly-prob" style="display:block;">Your probability estimate —
          <span id="kelly-prob-val" title="Click to type a value" style="${valCss}">—%</span></label>
        <input id="kelly-prob" type="range" min="0" max="100" step="0.5"
               style="width:100%;margin:4px 0 8px;accent-color:#2a9d8f;display:block;">
        <label for="kelly-factor" style="display:block;"><a
             href="https://www.lesswrong.com/posts/TNWnK9g2EeRnQA8Dg/never-go-full-kelly"
             target="_blank" rel="noopener" style="color:#2a9d8f;">Kelly factor</a> —
          <span id="kelly-factor-val" title="Click to type a value" style="${valCss}">50%</span> (50 = half Kelly)</label>
        <input id="kelly-factor" type="range" min="0" max="100" step="1"
               style="width:100%;margin:4px 0 8px;accent-color:#2a9d8f;display:block;">
        <div id="kelly-out" style="white-space:pre-line;border-top:1px solid;padding-top:6px;min-height:1em;"></div>
      </div>`;
    document.body.appendChild(box);
    applyTheme();

    const body = $("kelly-body"), toggle = $("kelly-toggle");
    const setCollapsed = (c) => {
      body.style.display = c ? "none" : "";
      toggle.textContent = c ? "+" : "–";
      try { localStorage.setItem(COLLAPSED_KEY, c ? "1" : ""); } catch (e) {}
    };
    $("kelly-head").addEventListener("click", () => setCollapsed(body.style.display !== "none"));
    try { if (localStorage.getItem(COLLAPSED_KEY) === "1") setCollapsed(true); } catch (e) {}

    let storedKelly = NaN;
    try { storedKelly = parseFloat(localStorage.getItem(KELLY_KEY)); } catch (e) {}
    setKelly(Number.isFinite(storedKelly) ? storedKelly : 50); // isFinite, not ||: 0 is a valid setting
    try { $("kelly-balance").value = localStorage.getItem(BALANCE_KEY) || ""; } catch (e) {}

    let t;
    schedule = (ms) => { clearTimeout(t); t = setTimeout(refresh, ms); };
    $("kelly-balance").addEventListener("input", () => {
      try { localStorage.setItem(BALANCE_KEY, $("kelly-balance").value); } catch (e) {}
      schedule(250);
    });
    const saveHeld = () => {
      if (!state.market) return;
      try {
        localStorage.setItem(HELD_KEY(state.market.ticker),
          JSON.stringify({ n: parseFloat($("kelly-held").value) || 0, side: $("kelly-held-side").value }));
      } catch (e) {}
      schedule(250);
    };
    $("kelly-held").addEventListener("input", saveHeld);
    $("kelly-held-side").addEventListener("change", saveHeld);
    $("kelly-prob").addEventListener("input", () => {
      setProb(parseFloat($("kelly-prob").value), true);
      schedule(250);
    });
    $("kelly-factor").addEventListener("input", () => {
      setKelly(parseFloat($("kelly-factor").value), true);
      schedule(250);
    });
    attachEditable("kelly-prob-val", () => (probPct != null ? String(+probPct.toFixed(1)) : ""),
      (v) => { setProb(v); schedule(0); });
    attachEditable("kelly-factor-val", () => String(Math.round(kellyPct)),
      (v) => { setKelly(v); schedule(0); });
    return box;
  }

  function removePanel() {
    const el = $("kelly-panel");
    if (el) el.remove();
  }

  // ---------- data + compute ----------
  // Markets often resolve well before their close date. The days figure in the
  // annualized line is click-to-edit: type when you expect resolution (blank
  // restores the close date). Only the annualized return uses it.
  let daysOverride = null;
  function appendAnnualized(out, payoutRatio, closeDays, recompute) {
    const days = daysOverride != null ? daysOverride : closeDays;
    if (!(days > 0)) return;
    const ann = Math.pow(payoutRatio, 365.25 / days) - 1;
    const annText = ann > 100 ? ">10,000%" : (100 * ann).toLocaleString("en-US", { maximumFractionDigits: 1 }) + "%";
    const span = document.createElement("span");
    span.textContent = days < 1 ? "<1 day" : Math.round(days) + " days";
    span.title = "Click to set when you expect this to resolve (clear it to use the close date)";
    span.style.cssText = "cursor:pointer;font-weight:bold;text-decoration:underline dotted;";
    span.addEventListener("click", () => {
      const inp = document.createElement("input");
      inp.type = "number"; inp.min = "0"; inp.step = "any"; inp.className = "kelly-input";
      inp.style.cssText = "width:5em;font:inherit;padding:0 4px;border:1px solid;border-radius:4px;";
      inp.value = String(+days.toFixed(1));
      span.replaceWith(inp); applyTheme();
      inp.focus(); inp.select();
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") inp.blur(); });
      inp.addEventListener("blur", () => {
        const v = parseFloat(inp.value);
        daysOverride = v > 0 ? v : null;
        recompute();
      }, { once: true });
    });
    out.append(`\nAnnualized return: ${annText} (`, span,
      daysOverride != null ? " to resolution, your estimate)" : " until close)");
  }

  const state = { market: null, options: [], books: { YES: null, NO: null } };

  // Switch the panel to one option (binary market). The estimate is per option,
  // so the slider restarts at that option's price; held contracts are restored.
  function selectMarket(m) {
    daysOverride = null;  // a resolution estimate belongs to one market
    state.market = m;
    state.books = { YES: null, NO: null };
    probPct = null;
    const pick = $("kelly-option");
    if (pick) pick.value = m.ticker;
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(HELD_KEY(m.ticker)) || "null"); } catch (e) {}
    $("kelly-held").value = saved && saved.n ? saved.n : "";
    $("kelly-held-side").value = saved ? saved.side : "YES";
    const pm = yesProb(m);
    if (isFinite(pm)) setProb(100 * pm);
    refresh();
  }
  function fillOptions(options) {
    const pick = $("kelly-option"), label = $("kelly-option-label");
    if (!pick || options.length < 2) return;
    pick.innerHTML = '<option value="" disabled selected>Pick an option…</option>';
    for (const m of options) {
      const o = document.createElement("option");
      o.value = m.ticker;
      const pm = yesProb(m);
      o.textContent = optionName(m) + (isFinite(pm) ? ` — ${pct(pm)}` : "");
      pick.appendChild(o);
    }
    label.style.display = "block";
    pick.addEventListener("change", () => {
      const m = state.options.find((x) => x.ticker === pick.value);
      if (m) selectMarket(m);
    });
  }

  async function getBook(side) {
    if (!state.books[side]) {
      const r = await j(`${KALSHI}/markets/${encodeURIComponent(state.market.ticker)}/orderbook`);
      state.books[side] = buyLevels((r && (r.orderbook || r.orderbook_fp)) || {}, side);
    }
    return state.books[side];
  }

  async function refresh() {
    const out = $("kelly-out");
    if (!out || !state.market) return;
    const m = state.market;
    try {
      const B = parseFloat($("kelly-balance").value);
      if (!(B > 0)) { out.textContent = "Enter your available cash."; return; }
      if (probPct == null) { out.textContent = "Set your probability estimate."; return; }
      out.textContent = "…";
      const held = Math.max(parseFloat($("kelly-held").value) || 0, 0), heldSide = $("kelly-held-side").value;
      const eYes = heldSide === "YES" ? held : 0, eNo = heldSide === "NO" ? held : 0;

      const pm = yesProb(m);
      if (!(pm > 0 && pm < 1)) { out.textContent = "This market has no usable price yet."; return; }
      const f = Math.min(Math.max(kellyPct / 100, 0), 1);
      const pYes = f * (probPct / 100) + (1 - f) * pm;
      const side = pYes > pm ? "YES" : "NO";
      const { levels, notional } = await getBook(side);
      if (state.market !== m) return; // switched option while fetching
      if (!levels.length) { out.textContent = `Nobody is selling ${side} right now — can't size a bet.`; return; }

      const J = (M) => {
        const { shares } = walkAsks(levels, M);
        const wYes = B - M + eYes + (side === "YES" ? shares : 0);
        const wNo  = B - M + eNo  + (side === "NO"  ? shares : 0);
        return wYes > 0 && wNo > 0 ? pYes * Math.log(wYes) + (1 - pYes) * Math.log(wNo) : -Infinity;
      };
      const M = maximize(J, 0, Math.min(B, notional) * (1 - 1e-9));

      let annual = null;  // [payout/cost ratio, days to close] once there's a bet
      const lines = [`Bankroll ${usd(B)}, Kelly-adjusted estimate ${pct(pYes)}`];
      if (held) lines.push(`Your position: ${held} ${heldSide} contracts`);
      if (Math.abs(pYes - pm) < 1e-9 || M < 0.01) {
        lines.push("Recommended bet: $0 — too close to the market price, after fees.");
      } else {
        const { shares, fees, fillPrice } = walkAsks(levels, M);
        const pWin = side === "YES" ? pYes : 1 - pYes;
        lines.push(
          `Recommended bet: ${usd(M)} on ${side} (fees included)`,
          `≈ ${Math.floor(shares)} contracts at up to ${Math.round(fillPrice * 100)}¢, fees ≈ ${usd(fees)}`,
          `Payout if ${side}: ${usd(shares)} (profit ${usd(shares - M)})`,
          `Expected profit: ${usd(pWin * shares - M)}`
        );
        annual = [(pWin * shares) / M, closeDays(m)];
      }
      out.textContent = lines.join("\n");
      if (annual) appendAnnualized(out, annual[0], annual[1], refresh);
    } catch (e) {
      out.textContent = "Error: " + e.message;
    }
  }

  // ---------- SPA navigation ----------
  let currentPath = null;
  async function onNavigate() {
    const path = location.pathname;
    if (path === currentPath) return;
    currentPath = path;
    removePanel();
    state.market = null; state.options = [];
    const { market: m, options } = await resolveLink(path);
    if (path !== currentPath) return; // navigated away while fetching
    if (!(m && isOpen(m)) && options.length < 2) return; // nothing to size here
    state.options = options;
    buildPanel();
    fillOptions(options);
    if (m && isOpen(m)) selectMarket(m);
    else $("kelly-out").textContent = `This event has ${options.length} options — pick one above.`;
  }

  onNavigate();
  setInterval(onNavigate, 500); // Kalshi is a SPA; poll for client-side navigation
})();
