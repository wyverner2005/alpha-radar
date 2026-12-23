/**
 * Alpha Radar V2 — Hardened Dual-Timeframe K-Line Engine
 * Improvements over V1:
 * - Request deduplication (in-flight Maps for local cache, Market Radar shards, Stock Proxy, Binance)
 * - Automatic retry with exponential backoff on transient failures (never retries invalid Binance -1121)
 * - Strict error isolation per canvas slot + inline retry button (one failed chart never breaks others)
 * - Explicit source status returned for every chart ("Market Radar 快取" / "RS Stock Proxy" / "Binance 永續")
 * - Verbatim RS Scanner dark (#292c35) & light cream (#FAF0E1) palettes, SMA30/45/60, exact vol/prevVol 2.5x & 5x sudden vol
 * - Zero fabricated or interpolated candles
 */
window.AlphaKlineV2 = (function () {
  "use strict";

  const DATA_BASE = "../data";
  const MR_CHARTS_BASE = "https://wyverner2005.github.io/market-radar/data/charts";
  const DEFAULT_STOCK_PROXY = "https://rs-stock-proxy.wyverner2005.workers.dev";
  const LIVE_TTL_MS = 120000;

  const cache = {
    localTW: null,
    localUS: null,
    shards: new Map(),
    live: new Map(),
    inFlight: new Map(),
    invalidPairs: new Map(),
  };

  let binancePauseUntil = 0;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function fetchJsonWithRetry(url, { retries = 2, timeoutMs = 12000, isBinance = false } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (isBinance && Date.now() < binancePauseUntil) {
        throw Object.assign(new Error("Binance 限流冷卻中，請稍後重試"), { retryable: true });
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const resp = await fetch(url, { signal: ctrl.signal, cache: isBinance ? "no-store" : "default" });
        if (isBinance && [418, 429].includes(resp.status)) {
          binancePauseUntil = Date.now() + 60000;
          throw Object.assign(new Error("Binance 限流，請稍後重試"), { retryable: true });
        }
        const data = await resp.json();
        if (!resp.ok) {
          if (isBinance && data && data.code === -1121) {
            throw Object.assign(new Error("Binance 無此交易對"), { invalid: true, retryable: false });
          }
          throw Object.assign(new Error(`HTTP ${resp.status}`), { retryable: resp.status >= 500 });
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (err && err.invalid) throw err;
        if (attempt < retries) await sleep(400 * Math.pow(2, attempt));
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastErr && lastErr.name === "AbortError") throw new Error("連線逾時，可點擊重試");
    throw lastErr || new Error("行情資料載入失敗");
  }

  function dedupRequest(key, fn) {
    if (cache.inFlight.has(key)) return cache.inFlight.get(key);
    const p = Promise.resolve().then(fn).finally(() => cache.inFlight.delete(key));
    cache.inFlight.set(key, p);
    return p;
  }

  async function ensureLocalCache(market) {
    const m = market.toLowerCase();
    if (m !== "tw" && m !== "us") return {};
    const slot = m === "tw" ? "localTW" : "localUS";
    if (cache[slot]) return cache[slot];
    return dedupRequest(`local:${m}`, async () => {
      try {
        const r = await fetch(`${DATA_BASE}/charts/${m}_candidates.json`);
        cache[slot] = r.ok ? await r.json() : {};
      } catch (_) {
        cache[slot] = {};
      }
      return cache[slot];
    });
  }

  async function fetchMRShard(market, shardIdx) {
    if (shardIdx == null) return null;
    const key = `shard:${market.toLowerCase()}:${shardIdx}`;
    if (cache.shards.has(key)) return cache.shards.get(key);
    return dedupRequest(key, async () => {
      try {
        const data = await fetchJsonWithRetry(`${MR_CHARTS_BASE}/${market.toLowerCase()}/s${shardIdx}.json`, { retries: 1 });
        cache.shards.set(key, data);
        return data;
      } catch (_) {
        return null;
      }
    });
  }

  function resolveBinancePair(item) {
    const raw = String(item.api_symbol || item.symbol || "").trim().toUpperCase().replace(/^BINANCE:/, "").replace(/\.P$/, "");
    const disp = String(item.tv_symbol || item.symbol || "").toUpperCase();
    if (raw === "HYPE") return { symbol: "HYPEUSDT", futures: true };
    if (!/^[A-Z0-9]{2,30}(USDT|USDC|FDUSD|BTC|ETH|BNB)$/.test(raw)) return null;
    return { symbol: raw, futures: disp.endsWith(".P") || /永續/.test(item.company_name || "") };
  }

  async function fetchBinance(item, tf, force = false) {
    const pair = resolveBinancePair(item);
    if (!pair) return { candles: [], source: "Binance", error: "此代幣非明確 Binance 交易對（不推測）", retryable: false };
    const key = `BN:${pair.futures ? "F" : "S"}:${pair.symbol}:${tf}`;
    const cached = cache.live.get(key);
    if (!force && cached && Date.now() - cached.fetchedAt < LIVE_TTL_MS) return cached;
    if ((cache.invalidPairs.get(key) || 0) > Date.now()) {
      return { candles: [], source: "Binance", error: "Binance 無此交易對", retryable: false };
    }
    const source = pair.futures ? "Binance 永續" : "Binance 現貨";
    return dedupRequest(key, async () => {
      try {
        const base = pair.futures ? "https://fapi.binance.com/fapi/v1/klines" : "https://api.binance.com/api/v3/klines";
        const raw = await fetchJsonWithRetry(`${base}?symbol=${encodeURIComponent(pair.symbol)}&interval=${encodeURIComponent(tf)}&limit=200`, { retries: 2, isBinance: true });
        if (!Array.isArray(raw) || raw.length < 5) {
          return { candles: [], source, error: "此週期 K 線不足", retryable: true };
        }
        const candles = raw.map((k) => ({
          time: Number(k[0]),
          open: parseFloat(k[1]),
          high: parseFloat(k[2]),
          low: parseFloat(k[3]),
          close: parseFloat(k[4]),
          volume: parseFloat(k[5]),
          quoteVolume: parseFloat(k[7]),
        }));
        const res = { candles, source, error: null, fetchedAt: Date.now(), retryable: true };
        cache.live.set(key, res);
        return res;
      } catch (e) {
        if (e && e.invalid) cache.invalidPairs.set(key, Date.now() + 300000);
        return cached
          ? { ...cached, stale: true, error: e.message }
          : { candles: [], source, error: e.message || "Binance 載入失敗", retryable: !(e && e.invalid) };
      }
    });
  }

  async function fetchStockProxy(yahooSymbol, tf, proxyBase, force = false) {
    const base = (proxyBase || DEFAULT_STOCK_PROXY).replace(/\/+$/, "");
    const key = `PROXY:${yahooSymbol}:${tf}`;
    const cached = cache.live.get(key);
    if (!force && cached && Date.now() - cached.fetchedAt < LIVE_TTL_MS) return cached;
    return dedupRequest(key, async () => {
      try {
        const data = await fetchJsonWithRetry(`${base}/?symbol=${encodeURIComponent(yahooSymbol)}&interval=${encodeURIComponent(tf)}`, { retries: 1 });
        if (!data || !data.ok || !Array.isArray(data.candles) || !data.candles.length) {
          return { candles: [], source: "RS Stock Proxy", error: "此週期暫無即時行情", retryable: true };
        }
        const candles = data.candles.map((c) => ({
          dateStr: tf === "1d" ? new Date(c.time).toISOString().slice(0, 10) : undefined,
          time: Number(c.time),
          open: Number(c.open),
          high: Number(c.high),
          low: Number(c.low),
          close: Number(c.close),
          volume: Number(c.volume || 0),
          quoteVolume: Number(c.close || 0) * Number(c.volume || 0),
        }));
        const res = { candles, source: "RS Stock Proxy", error: null, fetchedAt: Date.now(), retryable: true };
        cache.live.set(key, res);
        return res;
      } catch (e) {
        return { candles: [], source: "RS Stock Proxy", error: e.message || "Proxy 載入失敗", retryable: true };
      }
    });
  }

  function normalizeDaily(raw) {
    return (Array.isArray(raw) ? raw : []).map((b) => ({
      dateStr: String(b[0]),
      time: Date.parse(`${b[0]}T00:00:00Z`),
      open: Number(b[1]),
      high: Number(b[2]),
      low: Number(b[3]),
      close: Number(b[4]),
      volume: Number(b[5] || 0),
      quoteVolume: Number(b[4]) * Number(b[5] || 0),
    }));
  }

  function normalizeHourly(raw) {
    return (Array.isArray(raw) ? raw : []).map((b) => {
      const ts = Number(b[0]);
      return {
        time: ts > 1e11 ? ts : ts * 1000,
        open: Number(b[1]),
        high: Number(b[2]),
        low: Number(b[3]),
        close: Number(b[4]),
        volume: Number(b[5] || 0),
        quoteVolume: Number(b[4]) * Number(b[5] || 0),
      };
    });
  }

  async function loadCandles(item, tf, prefs, force = false) {
    if (item.market === "CRYPTO") return fetchBinance(item, tf, force);

    const extractTf = (obj) => {
      if (!obj) return null;
      if (tf === "1d" && obj.d1 && obj.d1.length >= 2) return normalizeDaily(obj.d1);
      if (tf === "1h" && obj.h1 && obj.h1.length >= 2) return normalizeHourly(obj.h1);
      return null;
    };

    const local = await ensureLocalCache(item.market);
    const localCandles = extractTf(local[item.symbol]);
    if (localCandles) {
      return { candles: localCandles, source: "Alpha 快取 (Market Radar)", error: null, retryable: true };
    }

    if (item.mr_shard != null) {
      const shard = await fetchMRShard(item.market, item.mr_shard);
      const shardCandles = extractTf(shard && shard[item.symbol]);
      if (shardCandles) {
        return { candles: shardCandles, source: "Market Radar 分片", error: null, retryable: true };
      }
    }

    if (item.yahoo_symbol) {
      return fetchStockProxy(item.yahoo_symbol, tf, prefs?.stockProxyUrl, force);
    }
    return { candles: [], source: "快取", error: `無 ${tf.toUpperCase()} 歷史行情（不補假資料）`, retryable: false };
  }

  function computeMA(values, period, type = "SMA") {
    const out = new Array(values.length).fill(null);
    if (!period || values.length < period) return out;
    if (type === "EMA") {
      const k = 2 / (period + 1);
      let s = 0;
      for (let i = 0; i < period; i++) s += values[i];
      let e = s / period;
      out[period - 1] = e;
      for (let i = period; i < values.length; i++) { e = values[i] * k + e * (1 - k); out[i] = e; }
    } else {
      let s = 0;
      for (let i = 0; i < values.length; i++) {
        s += values[i];
        if (i >= period) s -= values[i - period];
        if (i >= period - 1) out[i] = s / period;
      }
    }
    return out;
  }

  // STRICT RS Scanner definition: current bar volume / previous bar volume (separate from RVOL!)
  function computeSuddenVol(candles, mult1 = 2.5, mult2 = 5.0) {
    return candles.map((c, i) => {
      if (i === 0 || !(candles[i - 1].volume > 0)) return { level: 0, ratio: 0 };
      const ratio = c.volume / candles[i - 1].volume;
      return { level: ratio >= mult2 ? 2 : ratio >= mult1 ? 1 : 0, ratio };
    });
  }

  function fmtPrice(p) {
    if (!Number.isFinite(p)) return "--";
    const a = Math.abs(p);
    return a >= 1000 ? p.toFixed(1) : a >= 10 ? p.toFixed(2) : a >= 1 ? p.toFixed(3) : p.toFixed(4);
  }

  function fmtQuoteVol(v, market) {
    if (!Number.isFinite(v) || v <= 0) return "--";
    if (market === "TW") return v >= 1e8 ? `${(v / 1e8).toFixed(2)}億` : v >= 1e4 ? `${(v / 1e4).toFixed(0)}萬` : `${Math.round(v)}`;
    return v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${Math.round(v)}`;
  }

  function fmtTime(c, tf, tzPref, full = false) {
    if (tf === "1d") {
      const ds = String(c.dateStr || new Date(c.time).toISOString().slice(0, 10));
      return full ? ds : ds.slice(5).replace("-", "/");
    }
    const tz = tzPref || "Asia/Taipei";
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
      }).formatToParts(new Date(c.time));
      const m = {};
      parts.forEach((p) => { m[p.type] = p.value; });
      return `${m.month}/${m.day} ${m.hour === "24" ? "00" : m.hour}:${m.minute}`;
    } catch (_) {
      return new Date(c.time).toISOString().slice(5, 16).replace("T", " ");
    }
  }

  function drawChart(canvas, payload, item, tf, prefs, hoverIdx = -1) {
    if (!canvas) return;
    const isCream = prefs.chartTheme === "cream";
    const slot = canvas.parentElement;
    if (slot) {
      slot.classList.toggle("cream", isCream);
      slot.classList.toggle("cream-chart", isCream);
    }

    const viewState = canvas._viewState || { visibleBars: 92, panOffset: 0 };
    canvas._viewState = viewState;
    canvas._chartCtx = { payload, item, tf, prefs };

    const rect = canvas.getBoundingClientRect();
    const width = Math.max(180, Math.floor(rect.width));
    const height = Math.max(150, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const pal = isCream
      ? { bg: "#FAF0E1", grid: "rgba(0,0,0,0.06)", text: "#4a453e", wm: "rgba(0,0,0,0.06)", upF: "#FAF0E1", upS: "#1a1a1a", dnF: "#1a1a1a", dnS: "#1a1a1a", sp1: "#ff9800", sp2: "#c62828", vUp: "rgba(38,166,154,0.55)", vDn: "rgba(239,83,80,0.55)", ma: ["#5E1D8E", "#4A90E2", "#43A047"], ch: "rgba(0,0,0,0.35)", pillBg: "#222", pillTxt: "#fff", leg: "#1f2937" }
      : { bg: "#292c35", grid: "rgba(255,255,255,0.05)", text: "#9aa3b2", wm: "rgba(255,255,255,0.055)", upF: "#5d6d9e", upS: "#5d6d9e", dnF: "#beb287", dnS: "#beb287", sp1: "#4ade80", sp2: "#dda0dd", vUp: "rgba(93,109,158,0.55)", vDn: "rgba(190,178,135,0.55)", ma: ["#aeb7c4", "#8b95a5", "#6e788a"], ch: "rgba(255,255,255,0.32)", pillBg: "#3c4352", pillTxt: "#e6edf3", leg: "#e6edf3" };

    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, width, height);

    const all = payload?.candles || [];
    if (all.length < 2) return;

    const closes = all.map((c) => c.close);
    const maPeriods = prefs.maPeriods || [30, 45, 60];
    const maAll = maPeriods.map((p) => computeMA(closes, p, prefs.maType || "SMA"));
    const svAll = computeSuddenVol(all, Number(prefs.mult1 || 2.5), Number(prefs.mult2 || 5.0));

    const visCount = Math.max(24, Math.min(all.length, viewState.visibleBars || 92));
    const maxPan = Math.max(0, all.length - visCount);
    const pan = Math.max(0, Math.min(maxPan, Math.round(viewState.panOffset || 0)));
    viewState.panOffset = pan;
    const endIdx = all.length - pan;
    const startIdx = Math.max(0, endIdx - visCount);

    const candles = all.slice(startIdx, endIdx);
    const maVis = maAll.map((a) => a.slice(startIdx, endIdx));
    const svVis = svAll.slice(startIdx, endIdx);

    const padTop = width < 440 ? 42 : 26;
    const padBottom = 20;
    const padLeft = 8;
    const padRight = 56;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(50, height - padTop - padBottom);
    const volH = Math.floor(plotH * 0.22);
    const priceH = plotH - volH;

    let minP = Infinity, maxP = -Infinity;
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].low < minP) minP = candles[i].low;
      if (candles[i].high > maxP) maxP = candles[i].high;
      for (let m = 0; m < maVis.length; m++) {
        const v = maVis[m][i];
        if (v != null) { if (v < minP) minP = v; if (v > maxP) maxP = v; }
      }
    }
    const pad = (maxP - minP || 1) * 0.08;
    minP -= pad; maxP += pad;

    const yOf = (p) => padTop + ((maxP - p) / (maxP - minP)) * priceH;
    const stepX = plotW / Math.max(candles.length + 2.5, 1);
    const xOf = (i) => padLeft + (i + 0.5) * stepX;
    canvas._geo = { padLeft, plotW, stepX, count: candles.length, maxPan };

    // Watermark
    ctx.fillStyle = pal.wm;
    ctx.font = `700 ${Math.min(28, Math.max(15, Math.floor(width / 12)))}px Inter, sans-serif`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(`${item.symbol}, ${tf.toUpperCase()}`, padLeft + plotW / 2, padTop + priceH / 2);

    // Grid & Right price axis
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const y = padTop + (priceH * g) / 4;
      ctx.strokeStyle = pal.grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padLeft, y); ctx.lineTo(width - padRight, y); ctx.stroke();
      ctx.fillStyle = pal.text;
      ctx.fillText(fmtPrice(maxP - ((maxP - minP) * g) / 4), width - padRight + 4, y);
    }

    // Volume
    let maxQV = 1;
    for (let i = 0; i < candles.length; i++) if (candles[i].quoteVolume > maxQV) maxQV = candles[i].quoteVolume;
    const volBase = padTop + plotH;
    const barW = Math.max(1.2, Math.min(8, stepX * 0.68));
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const h = (c.quoteVolume / maxQV) * (volH - 4);
      ctx.fillStyle = c.close >= c.open ? pal.vUp : pal.vDn;
      ctx.fillRect(xOf(i) - barW / 2, volBase - h, barW, h);
    }

    // Candles + Sudden Vol
    const cW = Math.max(1.4, Math.min(9, stepX * 0.68));
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const x = xOf(i), yO = yOf(c.open), yC = yOf(c.close), yH = yOf(c.high), yL = yOf(c.low);
      const isUp = c.close >= c.open;
      const sp = svVis[i].level;
      const spCol = sp === 2 ? pal.sp2 : sp === 1 ? pal.sp1 : null;
      const sCol = spCol || (isUp ? pal.upS : pal.dnS);
      const fCol = spCol ? (isCream && isUp ? pal.bg : spCol) : (isUp ? pal.upF : pal.dnF);

      ctx.strokeStyle = sCol; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, yH); ctx.lineTo(x, yL); ctx.stroke();
      ctx.fillStyle = fCol;
      ctx.fillRect(x - cW / 2, Math.min(yO, yC), cW, Math.max(1.1, Math.abs(yC - yO)));
      if (isCream && isUp) ctx.strokeRect(x - cW / 2, Math.min(yO, yC), cW, Math.max(1.1, Math.abs(yC - yO)));
    }

    // MA30 / 45 / 60
    maVis.forEach((arr, idx) => {
      ctx.strokeStyle = pal.ma[idx % pal.ma.length];
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < arr.length; i++) {
        if (arr[i] == null) continue;
        if (!started) { ctx.moveTo(xOf(i), yOf(arr[i])); started = true; } else ctx.lineTo(xOf(i), yOf(arr[i]));
      }
      ctx.stroke();
    });

    // Last price pill
    const lastC = candles[candles.length - 1];
    const yL = yOf(lastC.close);
    ctx.fillStyle = pal.pillBg;
    ctx.fillRect(width - padRight + 1, yL - 8, padRight - 2, 16);
    ctx.fillStyle = pal.pillTxt;
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.fillText(fmtPrice(lastC.close), width - padRight + 4, yL);

    // X ticks
    ctx.fillStyle = pal.text; ctx.font = '9.5px "JetBrains Mono", monospace';
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    const stepLbl = Math.max(1, Math.floor(candles.length / Math.max(2, Math.min(5, Math.floor(plotW / 76)))));
    for (let i = Math.floor(stepLbl * 0.7); i < candles.length - 2; i += stepLbl) {
      ctx.fillText(fmtTime(candles[i], tf, prefs.timezone, false), xOf(i), height - padBottom + 4);
    }

    // Crosshair & Legend
    const aIdx = hoverIdx >= 0 && hoverIdx < candles.length ? hoverIdx : candles.length - 1;
    if (hoverIdx >= 0 && hoverIdx < candles.length) {
      ctx.save(); ctx.setLineDash([3, 3]); ctx.strokeStyle = pal.ch;
      ctx.beginPath(); ctx.moveTo(xOf(hoverIdx), padTop); ctx.lineTo(xOf(hoverIdx), padTop + plotH);
      ctx.moveTo(padLeft, yOf(candles[hoverIdx].close)); ctx.lineTo(width - padRight, yOf(candles[hoverIdx].close));
      ctx.stroke(); ctx.restore();
    }
    const ac = candles[aIdx];
    const sv = svVis[aIdx];
    const maTxt = maPeriods.map((p, k) => maVis[k][aIdx] != null ? `MA${p}:${fmtPrice(maVis[k][aIdx])}` : "").filter(Boolean).join(" ");
    const volTxt = `額 ${fmtQuoteVol(ac.quoteVolume, item.market)}` + (sv.level > 0 ? ` ⚡${sv.ratio.toFixed(1)}x` : "");
    ctx.fillStyle = pal.leg; ctx.font = '600 10.5px "JetBrains Mono", monospace';
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText(`${tf.toUpperCase()} ${fmtTime(ac, tf, prefs.timezone, true)} C:${fmtPrice(ac.close)} ${maTxt}`, padLeft + 2, 12);
    if (padTop > 26) {
      ctx.fillStyle = isCream ? "#7c2d12" : "#fde68a";
      ctx.fillText(volTxt, padLeft + 2, 30);
    }
  }

  function bindInteractions(canvas) {
    if (!canvas || canvas.dataset.v2Bound === "1") return;
    canvas.dataset.v2Bound = "1";
    let drag = false, sx = 0, sp = 0;
    canvas.addEventListener("mousemove", (e) => {
      const st = canvas._chartCtx, g = canvas._geo;
      if (!st || !g) return;
      const x = e.clientX - canvas.getBoundingClientRect().left;
      if (drag) {
        canvas._viewState.panOffset = Math.max(0, Math.min(g.maxPan, sp + Math.round((x - sx) / Math.max(2, g.stepX))));
        drawChart(canvas, st.payload, st.item, st.tf, st.prefs, -1);
        return;
      }
      const idx = Math.floor((x - g.padLeft) / g.stepX);
      if (idx >= 0 && idx < g.count) drawChart(canvas, st.payload, st.item, st.tf, st.prefs, idx);
    });
    canvas.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !canvas._viewState) return;
      drag = true; sx = e.clientX - canvas.getBoundingClientRect().left; sp = canvas._viewState.panOffset || 0;
    });
    window.addEventListener("mouseup", () => { drag = false; });
    canvas.addEventListener("mouseleave", () => {
      drag = false;
      const st = canvas._chartCtx;
      if (st) drawChart(canvas, st.payload, st.item, st.tf, st.prefs, -1);
    });
  }

  /**
   * Error-isolated mount: renders a single K-line slot independently with source badge and inline Retry on error.
   */
  async function mountSlot(slotEl, item, tf, prefs, force = false) {
    if (!slotEl) return;
    const canvas = slotEl.querySelector("canvas");
    const statusChip = slotEl.querySelector(".kline-status-chip, .kline-tf-badge");
    const prevErr = slotEl.querySelector(".kline-error-box");
    if (prevErr) prevErr.remove();

    if (statusChip) statusChip.textContent = `${tf.toUpperCase()} · 載入中...`;
    try {
      bindInteractions(canvas);
      const payload = await loadCandles(item, tf, prefs, force);
      if (!payload.candles || payload.candles.length < 2) {
        const box = document.createElement("div");
        box.className = "kline-error-box";
        box.innerHTML = `
          <div><strong>${item.symbol} ${tf.toUpperCase()}</strong>：${payload.error || "資料缺失（不補假 K 線）"}</div>
          ${payload.retryable ? `<button class="btn btn-sm" type="button">↻ 重新載入此圖</button>` : ""}
        `;
        const btn = box.querySelector("button");
        if (btn) btn.onclick = () => mountSlot(slotEl, item, tf, prefs, true);
        slotEl.appendChild(box);
        if (statusChip) statusChip.textContent = `${tf.toUpperCase()} · ${payload.source || "失敗"}`;
        return;
      }
      drawChart(canvas, payload, item, tf, prefs, -1);
      if (statusChip) {
        statusChip.textContent = `${tf.toUpperCase()} · ${payload.source}${payload.stale ? " (快取)" : ""}`;
      }
    } catch (err) {
      const box = document.createElement("div");
      box.className = "kline-error-box";
      box.innerHTML = `<div>圖表載入例外（已隔離，不影響其他圖表）：${err.message || "未知錯誤"}</div><button class="btn btn-sm" type="button">↻ 重試</button>`;
      box.querySelector("button").onclick = () => mountSlot(slotEl, item, tf, prefs, true);
      slotEl.appendChild(box);
    }
  }

  function redrawVisible(prefs) {
    document.querySelectorAll(".kline-slot canvas, .kline-box canvas").forEach((c) => {
      if (c._chartCtx) {
        c._chartCtx.prefs = prefs;
        drawChart(c, c._chartCtx.payload, c._chartCtx.item, c._chartCtx.tf, prefs, -1);
      }
    });
  }

  return { mountSlot, redrawVisible, DEFAULT_STOCK_PROXY };
})();
