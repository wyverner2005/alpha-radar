/**
 * Alpha Radar — Dual-Timeframe K-Line Engine (Verbatim RS Scanner V2 & Market Radar Parity)
 *
 * Strictly preserves:
 * - Dark (#292c35) & Cream (#FAF0E1) RS Scanner candlestick palettes
 * - SMA30 / SMA45 / SMA60 + custom MA periods & SMA/EMA toggle
 * - Sudden volume EXACT definition: current_volume / previous_bar_volume (2.5x / 5.0x customizable)
 * - Volume histogram + Volume MA + Golden turnover/avg-volume capsule
 * - Crypto: 4H (large) + 30M (small) via live Binance Futures/Spot API
 * - TW/US: 1D (large) + 1H (small) cache-first (Alpha Radar cache -> Market Radar shard -> RS Stock Proxy fallback)
 * - Zero fabricated or interpolated candles
 * - Crosshair, drag pan, Ctrl/Lightbox wheel zoom, IANA timezone awareness
 */
window.AlphaKline = (function () {
  "use strict";

  const MR_CHARTS_BASE = "https://wyverner2005.github.io/market-radar/data/charts";
  const DEFAULT_STOCK_PROXY = "https://rs-stock-proxy.wyverner2005.workers.dev";

  const chartCache = {
    tw: null,
    us: null,
    shards: new Map(),
    live: new Map(),
  };

  function resolveTimeZone(tzPref, market) {
    if (tzPref === "Asia/Taipei") return "Asia/Taipei";
    if (tzPref === "America/New_York") return "America/New_York";
    if (tzPref === "UTC") return "UTC";
    if (tzPref === "EXCHANGE") return market === "TW" ? "Asia/Taipei" : market === "US" ? "America/New_York" : "UTC";
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Taipei";
    } catch (_) {
      return "Asia/Taipei";
    }
  }

  function formatCandleTime(candle, tf, tzPref, market, full = false) {
    if (tf === "1d" || tf === "1w") {
      const ds = String(candle.dateStr || new Date(candle.time).toISOString().slice(0, 10));
      return full ? ds : ds.slice(5).replace("-", "/");
    }
    const tz = resolveTimeZone(tzPref, market);
    const d = new Date(candle.time);
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(d);
      const m = {};
      parts.forEach((p) => { m[p.type] = p.value; });
      const hh = m.hour === "24" ? "00" : m.hour;
      return `${m.month}/${m.day} ${hh}:${m.minute}`;
    } catch (_) {
      return d.toISOString().slice(5, 16).replace("T", " ");
    }
  }

  function formatPrice(p) {
    if (!Number.isFinite(p)) return "--";
    const abs = Math.abs(p);
    if (abs >= 1000) return p.toFixed(1);
    if (abs >= 10) return p.toFixed(2);
    if (abs >= 1) return p.toFixed(3);
    return p.toFixed(4);
  }

  function formatQuoteVol(v, market) {
    if (!Number.isFinite(v) || v <= 0) return "--";
    if (market === "TW") {
      if (v >= 1e8) return `${(v / 1e8).toFixed(2)}億`;
      if (v >= 1e4) return `${(v / 1e4).toFixed(0)}萬`;
      return `${Math.round(v)}`;
    }
    if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
    return `$${Math.round(v)}`;
  }

  function normalizeDaily(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map((b) => ({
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
    if (!Array.isArray(raw)) return [];
    return raw.map((b) => {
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

  function computeMA(values, period, type = "SMA") {
    const out = new Array(values.length).fill(null);
    if (!period || period <= 0 || values.length < period) return out;
    if (type === "EMA") {
      const k = 2 / (period + 1);
      let sum = 0;
      for (let i = 0; i < period; i++) sum += values[i];
      let ema = sum / period;
      out[period - 1] = ema;
      for (let i = period; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
        out[i] = ema;
      }
    } else {
      let sum = 0;
      for (let i = 0; i < values.length; i++) {
        sum += values[i];
        if (i >= period) sum -= values[i - period];
        if (i >= period - 1) out[i] = sum / period;
      }
    }
    return out;
  }

  // STRICT RS Scanner definition: current bar volume / immediately preceding bar volume
  function computeSuddenVolumeFlags(candles, mult1 = 2.5, mult2 = 5.0) {
    return candles.map((c, i) => {
      if (i === 0 || !(candles[i - 1].volume > 0)) return { level: 0, ratio: 0 };
      const ratio = c.volume / candles[i - 1].volume;
      if (ratio >= mult2) return { level: 2, ratio };
      if (ratio >= mult1) return { level: 1, ratio };
      return { level: 0, ratio };
    });
  }

  function getVolMAPeriod(tf, market) {
    if (market === "CRYPTO") return tf === "30m" ? 48 : tf === "4h" ? 6 : 20;
    if (market === "TW") return tf === "1h" ? 5 : 20;
    return tf === "1h" ? 7 : 20;
  }

  async function ensureLocalCandidateCache(market) {
    const m = market.toLowerCase();
    if (m !== "tw" && m !== "us") return {};
    if (chartCache[m]) return chartCache[m];
    try {
      const r = await fetch(`../data/charts/${m}_candidates.json`);
      if (r.ok) {
        chartCache[m] = await r.json();
        return chartCache[m];
      }
    } catch (_) {}
    chartCache[m] = {};
    return chartCache[m];
  }

  async function fetchMarketRadarShard(market, shardIdx) {
    if (shardIdx == null) return null;
    const key = `${market.toLowerCase()}_s${shardIdx}`;
    if (chartCache.shards.has(key)) return chartCache.shards.get(key);
    try {
      const r = await fetch(`${MR_CHARTS_BASE}/${market.toLowerCase()}/s${shardIdx}.json`);
      if (r.ok) {
        const j = await r.json();
        chartCache.shards.set(key, j);
        return j;
      }
    } catch (_) {}
    return null;
  }

  // Only query explicit Binance trading pairs. HYPE is a verified Hyperliquid
  // USD-M contract; other social-intelligence tickers are not assumed listed.
  function resolveBinancePair(item) {
    const raw = String(item.api_symbol || item.symbol || "").trim().toUpperCase()
      .replace(/^BINANCE:/, "").replace(/\.P$/, "");
    const display = String(item.tv_symbol || item.symbol || "").toUpperCase();
    if (raw === "HYPE") return { symbol: "HYPEUSDT", futures: true };
    if (!/^[A-Z0-9]{2,30}(USDT|USDC|FDUSD|BTC|ETH|BNB)$/.test(raw)) return null;
    return { symbol: raw, futures: display.endsWith(".P") || /永續/.test(item.company_name || "") };
  }

  const binancePending = new Map();
  const binanceQueue = [];
  const binanceInvalid = new Map();
  let binanceActive = 0;
  let binancePauseUntil = 0;
  const BINANCE_TTL = 120000;

  function pumpBinance() {
    while (binanceActive < 2 && binanceQueue.length) {
      const job = binanceQueue.shift();
      binanceActive++;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
        binanceActive--;
        pumpBinance();
      });
    }
  }

  function queueBinance(run) {
    return new Promise((resolve, reject) => {
      binanceQueue.push({ run, resolve, reject });
      pumpBinance();
    });
  }

  async function binanceJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const resp = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if ([418, 429].includes(resp.status)) {
        const header = resp.headers.get("Retry-After");
        const wait = Number(header) > 0 ? Number(header) * 1000 : Date.parse(header || "") - Date.now();
        binancePauseUntil = Math.max(binancePauseUntil, Date.now() + Math.max(60000, wait || 0));
        throw new Error("Binance 限流，稍後重試");
      }
      if ([403, 451].includes(resp.status)) throw new Error("Binance 存取受限 HTTP " + resp.status);
      const raw = await resp.json();
      if (!resp.ok) {
        if (raw && raw.code === -1121) {
          const err = new Error("Binance 無此交易對"); err.invalid = true; throw err;
        }
        throw new Error("Binance HTTP " + resp.status);
      }
      return raw;
    } catch (e) {
      if (e.name === "AbortError") throw new Error("Binance 連線逾時");
      if (e.name === "TypeError") throw new Error("Binance 網路／CORS 連線失敗");
      throw e;
    } finally { clearTimeout(timer); }
  }

  function binanceCacheKey(pair, tf) {
    return `CRYPTO:${pair.futures ? "FUT" : "SPOT"}:${pair.symbol}:${tf}`;
  }

  function getBinanceSnapshot(item, tf) {
    const pair = resolveBinancePair(item);
    return pair ? chartCache.live.get(binanceCacheKey(pair, tf)) : null;
  }

  async function fetchBinanceKlines(pair, tf) {
    const cacheKey = binanceCacheKey(pair, tf);
    const cached = chartCache.live.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < BINANCE_TTL) return cached;
    if (binancePending.has(cacheKey)) return binancePending.get(cacheKey);
    const source = pair.futures ? "Binance 永續" : "Binance 現貨";
    const pairKey = source + ":" + pair.symbol;
    const fail = (error, retryable = true) => cached
      ? { ...cached, stale: true, error, retryable }
      : { candles: [], source, error, retryable };
    const promise = queueBinance(async () => {
      if ((binanceInvalid.get(pairKey) || 0) > Date.now()) return fail("Binance 無此交易對", false);
      if (Date.now() < binancePauseUntil) return fail("Binance 限流，稍後重試");
      // Never silently substitute spot candles for a perpetual contract.
      const base = pair.futures ? "https://fapi.binance.com/fapi/v1/klines" : "https://api.binance.com/api/v3/klines";
      try {
        const raw = await binanceJson(`${base}?symbol=${encodeURIComponent(pair.symbol)}&interval=${encodeURIComponent(tf)}&limit=220`);
        if (!Array.isArray(raw) || raw.length < 5) return fail("Binance 此週期資料不足");
        const candles = raw.map(k => ({
          time: Number(k[0]), open: Number(k[1]), high: Number(k[2]),
          low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]), quoteVolume: Number(k[7]),
        }));
        if (candles.some(c => !Object.values(c).every(Number.isFinite) || c.time <= 0 || c.high < c.low))
          return fail("Binance 行情格式異常");
        const res = { candles, source, error: null, fetchedAt: Date.now() };
        chartCache.live.set(cacheKey, res);
        return res;
      } catch (e) {
        if (e.invalid) binanceInvalid.set(pairKey, Date.now() + 300000);
        return fail(e.message || "Binance 行情取得失敗", !e.invalid);
      }
    });
    binancePending.set(cacheKey, promise);
    try { return await promise; } finally { binancePending.delete(cacheKey); }
  }

  async function fetchStockProxyKlines(yahooSymbol, tf, proxyBase) {
    const base = (proxyBase || DEFAULT_STOCK_PROXY).replace(/\/+$/, "");
    const cacheKey = `PROXY:${yahooSymbol}:${tf}`;
    if (chartCache.live.has(cacheKey)) return chartCache.live.get(cacheKey);
    try {
      const resp = await fetch(`${base}/?symbol=${encodeURIComponent(yahooSymbol)}&interval=${encodeURIComponent(tf)}`);
      if (!resp.ok) return { candles: [], source: "Stock Proxy", error: `Proxy HTTP ${resp.status}` };
      const data = await resp.json();
      if (!data || !data.ok || !Array.isArray(data.candles) || !data.candles.length) {
        return { candles: [], source: "Stock Proxy", error: "此週期暫無即時行情" };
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
      const res = { candles, source: "RS Stock Proxy", error: null };
      chartCache.live.set(cacheKey, res);
      return res;
    } catch (_) {
      return { candles: [], source: "Stock Proxy", error: "此標的未收錄於快取且無法連線即時代理" };
    }
  }

  async function loadCandles(item, tf, prefs) {
    if (item.market === "CRYPTO") {
      const pair = resolveBinancePair(item);
      if (!pair) return { candles: [], source: "Binance", error: "尚未確認 Binance 交易對", retryable: false };
      return fetchBinanceKlines(pair, tf);
    }

    // 1. Pre-cached candidate JSON in Alpha Radar site/data/charts/
    const localCache = await ensureLocalCandidateCache(item.market);
    let rawObj = localCache[item.symbol];

    // 2. Fallback to Market Radar live GitHub Pages shard
    if (!rawObj && item.mr_shard != null) {
      const shard = await fetchMarketRadarShard(item.market, item.mr_shard);
      if (shard && shard[item.symbol]) rawObj = shard[item.symbol];
    }

    if (rawObj) {
      if (tf === "1d" && rawObj.d1 && rawObj.d1.length) {
        return { candles: normalizeDaily(rawObj.d1), source: "Market Radar Cache", error: null };
      }
      if (tf === "1h" && rawObj.h1 && rawObj.h1.length) {
        return { candles: normalizeHourly(rawObj.h1), source: "Market Radar Cache", error: null };
      }
    }

    // 3. On-demand fallback via RS Scanner's Stock Proxy (never fabricates data)
    if (item.yahoo_symbol) {
      return fetchStockProxyKlines(item.yahoo_symbol, tf, prefs.stockProxyUrl);
    }
    return { candles: [], source: "Cache", error: `無 ${tf.toUpperCase()} 歷史行情快取` };
  }

  function drawChart(canvas, payload, item, tf, prefs, hoverIdx = -1) {
    if (!canvas) return;
    const viewState = canvas._viewState || { visibleBars: prefs.visibleBars || 92, panOffset: 0 };
    canvas._viewState = viewState;
    canvas._chartCtx = { payload, item, tf, prefs };

    const isCream = prefs.chartTheme === "cream";
    if (canvas.parentElement) canvas.parentElement.classList.toggle("cream-chart", isCream);

    const rect = canvas.getBoundingClientRect();
    const width = Math.max(180, Math.floor(rect.width));
    const height = Math.max(150, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, width < 600 ? 1.5 : 2);

    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Exact RS Scanner V2 Dark & Cream palettes
    const pal = isCream
      ? {
          bg: "#FAF0E1",
          grid: "rgba(0, 0, 0, 0.06)",
          text: "#4a453e",
          watermark: "rgba(0, 0, 0, 0.06)",
          upFill: "#FAF0E1",
          upStroke: "#1a1a1a",
          downFill: "#1a1a1a",
          downStroke: "#1a1a1a",
          spike1: "#ff9800",
          spike2: "#c62828",
          volUp: "rgba(38, 166, 154, 0.55)",
          volDown: "rgba(239, 83, 80, 0.55)",
          volMA: "rgba(74, 69, 62, 0.75)",
          maColors: ["#5E1D8E", "#4A90E2", "#43A047"],
          crosshair: "rgba(0, 0, 0, 0.35)",
          priceTagBg: "#222222",
          priceTagText: "#ffffff",
          lastDash: "rgba(185, 28, 28, 0.5)",
          legendText: "#1f2937",
        }
      : {
          bg: "#292c35",
          grid: "rgba(255, 255, 255, 0.05)",
          text: "#9aa3b2",
          watermark: "rgba(255, 255, 255, 0.055)",
          upFill: "#5d6d9e",
          upStroke: "#5d6d9e",
          downFill: "#beb287",
          downStroke: "#beb287",
          spike1: "#4ade80",
          spike2: "#dda0dd",
          volUp: "rgba(93, 109, 158, 0.55)",
          volDown: "rgba(190, 178, 135, 0.55)",
          volMA: "rgba(215, 222, 232, 0.65)",
          maColors: ["#aeb7c4", "#8b95a5", "#6e788a"],
          crosshair: "rgba(255, 255, 255, 0.34)",
          priceTagBg: "#3c4352",
          priceTagText: "#e6edf3",
          lastDash: "rgba(147, 197, 253, 0.45)",
          legendText: "#e6edf3",
        };

    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, width, height);

    const allCandles = payload?.candles || [];
    if (allCandles.length < 2) {
      ctx.fillStyle = pal.text;
      ctx.font = '600 12.5px "Noto Sans TC", Inter, sans-serif';
      ctx.textAlign = "center";
      ctx.fillText(payload?.error || `${item.symbol} ${tf.toUpperCase()} 資料缺失（不以假資料補齊）`, width / 2, height / 2, width - 20);
      if (payload?.retryable) ctx.fillText("點一下重試", width / 2, height / 2 + 22);
      return;
    }

    const closes = allCandles.map((c) => c.close);
    const qVols = allCandles.map((c) => c.quoteVolume || 0);
    const maPeriods = prefs.maPeriods || [30, 45, 60];
    const maType = prefs.maType || "SMA";
    const maAll = maPeriods.map((p) => (p > 0 ? computeMA(closes, p, maType) : null));
    const volMAPeriod = getVolMAPeriod(tf, item.market);
    const volMAAll = computeMA(qVols, volMAPeriod, "SMA");
    const svAll = computeSuddenVolumeFlags(allCandles, Number(prefs.mult1 || 2.5), Number(prefs.mult2 || 5.0));

    const visCount = Math.max(24, Math.min(allCandles.length, viewState.visibleBars || 92));
    const maxPan = Math.max(0, allCandles.length - visCount);
    const pan = Math.max(0, Math.min(maxPan, Math.round(viewState.panOffset || 0)));
    viewState.panOffset = pan;
    const endIdx = allCandles.length - pan;
    const startIdx = Math.max(0, endIdx - visCount);

    const candles = allCandles.slice(startIdx, endIdx);
    const maVis = maAll.map((arr) => (arr ? arr.slice(startIdx, endIdx) : null));
    const volMA = volMAAll.slice(startIdx, endIdx);
    const svVis = svAll.slice(startIdx, endIdx);

    const padTop = width < 520 ? 44 : 26;
    const padBottom = 20;
    const padLeft = 8;
    const padRight = 58;
    const rightSpaceBars = 2.5;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(50, height - padTop - padBottom);
    const volH = Math.floor(plotH * 0.22);
    const priceH = plotH - volH;

    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].low < minP) minP = candles[i].low;
      if (candles[i].high > maxP) maxP = candles[i].high;
      for (let m = 0; m < maVis.length; m++) {
        const v = maVis[m] ? maVis[m][i] : null;
        if (v != null) {
          if (v < minP) minP = v;
          if (v > maxP) maxP = v;
        }
      }
    }
    if (!Number.isFinite(minP) || !Number.isFinite(maxP) || minP === maxP) {
      minP = (candles[0]?.close || 1) * 0.99;
      maxP = (candles[0]?.close || 1) * 1.01;
    }
    const pPad = (maxP - minP) * 0.08;
    minP -= pPad;
    maxP += pPad;

    const yOfPrice = (p) => padTop + ((maxP - p) / (maxP - minP)) * priceH;
    const stepX = plotW / Math.max(candles.length + rightSpaceBars, 1);
    const xOfIdx = (i) => padLeft + (i + 0.5) * stepX;

    canvas._chartGeo = { padLeft, padRight, padTop, padBottom, plotW, plotH, stepX, count: candles.length, maxPan };

    // Watermark
    ctx.save();
    ctx.fillStyle = pal.watermark;
    ctx.font = `700 ${Math.min(30, Math.max(15, Math.floor(width / 12)))}px Inter, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${item.symbol}, ${tf.toUpperCase()}`, padLeft + plotW / 2, padTop + priceH / 2);
    ctx.restore();

    // Horizontal grid & price axis
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const y = padTop + (priceH * g) / 4;
      const val = maxP - ((maxP - minP) * g) / 4;
      ctx.strokeStyle = pal.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();
      ctx.fillStyle = pal.text;
      ctx.fillText(formatPrice(val), width - padRight + 4, y);
    }

    // Volume bars & Volume MA
    let maxQV = 0;
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].quoteVolume > maxQV) maxQV = candles[i].quoteVolume;
      if (volMA[i] != null && volMA[i] > maxQV) maxQV = volMA[i];
    }
    maxQV = maxQV || 1;
    const volBaseY = padTop + plotH;
    const barW = Math.max(1.2, Math.min(8, stepX * 0.68));
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const h = (c.quoteVolume / maxQV) * (volH - 4);
      ctx.fillStyle = c.close >= c.open ? pal.volUp : pal.volDown;
      ctx.fillRect(xOfIdx(i) - barW / 2, volBaseY - h, barW, h);
    }
    ctx.strokeStyle = pal.volMA;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    let startedV = false;
    for (let i = 0; i < candles.length; i++) {
      if (volMA[i] == null) continue;
      const x = xOfIdx(i);
      const y = volBaseY - (volMA[i] / maxQV) * (volH - 4);
      if (!startedV) { ctx.moveTo(x, y); startedV = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Candlesticks + Sudden Volume Highlight (2.5x / 5.0x)
    const candleW = Math.max(1.4, Math.min(9, stepX * 0.68));
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const x = xOfIdx(i);
      const yO = yOfPrice(c.open);
      const yC = yOfPrice(c.close);
      const yH = yOfPrice(c.high);
      const yL = yOfPrice(c.low);
      const isUp = c.close >= c.open;
      const spike = prefs.showSuddenVol !== false ? svVis[i].level : 0;
      const spikeCol = spike === 2 ? pal.spike2 : spike === 1 ? pal.spike1 : null;
      const strokeCol = spikeCol || (isUp ? pal.upStroke : pal.downStroke);
      const fillCol = spikeCol ? (isCream && isUp ? pal.bg : spikeCol) : (isUp ? pal.upFill : pal.downFill);

      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, yH);
      ctx.lineTo(x, yL);
      ctx.stroke();

      const top = Math.min(yO, yC);
      const bodyH = Math.max(1.1, Math.abs(yC - yO));
      ctx.fillStyle = fillCol;
      ctx.fillRect(x - candleW / 2, top, candleW, bodyH);
      if (isCream && isUp) {
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 1;
        ctx.strokeRect(x - candleW / 2, top, candleW, bodyH);
      }
    }

    // SMA30 / SMA45 / SMA60
    maVis.forEach((arr, mIdx) => {
      if (!arr) return;
      ctx.strokeStyle = pal.maColors[mIdx % pal.maColors.length];
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < arr.length; i++) {
        if (arr[i] == null) continue;
        const x = xOfIdx(i);
        const y = yOfPrice(arr[i]);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });

    // Last price dashed line & pill
    const lastC = candles[candles.length - 1];
    const yLast = yOfPrice(lastC.close);
    ctx.save();
    ctx.setLineDash([2, 2]);
    ctx.strokeStyle = pal.lastDash;
    ctx.beginPath();
    ctx.moveTo(padLeft, yLast);
    ctx.lineTo(width - padRight, yLast);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = pal.priceTagBg;
    ctx.fillRect(width - padRight + 1, yLast - 9, padRight - 2, 18);
    ctx.fillStyle = pal.priceTagText;
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(formatPrice(lastC.close), width - padRight + 4, yLast);

    // X-axis time ticks
    ctx.fillStyle = pal.text;
    ctx.font = '9.5px "JetBrains Mono", monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const minTickPx = tf === "1d" ? 68 : 96;
    const maxTicks = Math.max(2, Math.min(5, Math.floor(plotW / minTickPx)));
    const stepLbl = Math.max(1, Math.floor(candles.length / maxTicks));
    for (let i = Math.floor(stepLbl * 0.7); i < candles.length - 2; i += stepLbl) {
      ctx.fillText(formatCandleTime(candles[i], tf, prefs.timezone, item.market, false), xOfIdx(i), height - padBottom + 4);
    }

    // Crosshair
    const activeIdx = hoverIdx >= 0 && hoverIdx < candles.length ? hoverIdx : candles.length - 1;
    if (hoverIdx >= 0 && hoverIdx < candles.length) {
      const hx = xOfIdx(hoverIdx);
      const hy = yOfPrice(candles[hoverIdx].close);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = pal.crosshair;
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.moveTo(padLeft, hy);
      ctx.lineTo(width - padRight, hy);
      ctx.stroke();
      ctx.restore();
    }

    // Top-left Legend + Golden Turnover/Avg-Volume Capsule (Verbatim RS Scanner style)
    const ac = candles[activeIdx];
    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, 0, plotW, padTop);
    ctx.clip();
    const timeStr = formatCandleTime(ac, tf, prefs.timezone, item.market, true);
    const maSum = maPeriods
      .map((p, idx) => (p && maVis[idx] && maVis[idx][activeIdx] != null ? `${maType}${p}:${formatPrice(maVis[idx][activeIdx])}` : ""))
      .filter(Boolean)
      .join(" ");
    const activeSv = svVis[activeIdx];
    const isSpike = prefs.showSuddenVol !== false && activeSv.level > 0;
    const volLabel = `額 ${formatQuoteVol(ac.quoteVolume, item.market)}`
      + (volMA[activeIdx] != null ? ` MA${volMAPeriod}:${formatQuoteVol(volMA[activeIdx], item.market)}` : "")
      + (isSpike ? ` ⚡${activeSv.ratio.toFixed(1)}x` : "");
    const prefix = `${tf.toUpperCase()} ${timeStr} C:${formatPrice(ac.close)} ${maSum}`;

    const twoRows = padTop > 26;
    ctx.font = '600 10.5px "JetBrains Mono", monospace';
    const prefixW = ctx.measureText(prefix).width;
    ctx.font = '700 10.5px "JetBrains Mono", monospace';
    const volW = Math.min(plotW, ctx.measureText(volLabel).width + 10);
    const volX = twoRows ? padLeft + 2 : Math.max(padLeft, Math.min(padLeft + 2 + prefixW + 6, width - padRight - volW - 2));
    const volY = twoRows ? 24 : 4;

    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, 0, twoRows ? plotW : Math.max(0, volX - padLeft - 4), 22);
    ctx.clip();
    ctx.font = '600 10.5px "JetBrains Mono", monospace';
    ctx.fillStyle = pal.legendText;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(prefix, padLeft + 2, 12);
    ctx.restore();

    // Gold Capsule
    ctx.fillStyle = isCream ? "rgba(217, 173, 88, 0.34)" : "rgba(217, 173, 88, 0.24)";
    ctx.strokeStyle = isCream ? "#b45309" : "#D9AD58";
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(volX, volY, volW, 18, 4);
    else ctx.rect(volX, volY, volW, 18);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isSpike ? (isCream ? "#b91c1c" : "#fca5a5") : (isCream ? "#7c2d12" : "#fde68a");
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(volLabel, volX + 5, volY + 9);
    ctx.restore();
    if (payload.stale || payload.refreshing) {
      const stamp = new Date(payload.fetchedAt).toLocaleString("zh-TW", { hour12: false });
      ctx.fillStyle = isCream ? "#854d0e" : "#fde68a";
      ctx.font = '600 10px "Noto Sans TC", sans-serif';
      ctx.textAlign = "left";
      ctx.fillText(`${payload.refreshing ? "更新中" : "更新失敗"}・上次行情 ${stamp}`, 8, height - 22, width - 16);
    }
  }

  function bindCanvas(canvas) {
    if (!canvas || canvas.dataset.bound === "1") return;
    canvas.dataset.bound = "1";
    let dragging = false;
    let startX = 0;
    let startPan = 0;

    canvas.addEventListener("mousemove", (e) => {
      const st = canvas._chartCtx;
      const geo = canvas._chartGeo;
      if (!st || !geo) return;
      const x = e.clientX - canvas.getBoundingClientRect().left;
      if (dragging) {
        const dx = Math.round((x - startX) / Math.max(2, geo.stepX));
        canvas._viewState.panOffset = Math.max(0, Math.min(geo.maxPan, startPan + dx));
        drawChart(canvas, st.payload, st.item, st.tf, st.prefs, -1);
        return;
      }
      const idx = Math.floor((x - geo.padLeft) / geo.stepX);
      if (idx >= 0 && idx < geo.count) drawChart(canvas, st.payload, st.item, st.tf, st.prefs, idx);
    });

    canvas.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !canvas._viewState) return;
      dragging = true;
      startX = e.clientX - canvas.getBoundingClientRect().left;
      startPan = canvas._viewState.panOffset || 0;
      canvas.style.cursor = "grabbing";
    });

    canvas.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      canvas.style.cursor = "crosshair";
    });

    canvas.addEventListener("click", (e) => {
      const st = canvas._chartCtx;
      if (!st?.payload?.retryable || canvas._mounting) return;
      e.stopPropagation();
      mountCanvas(canvas, st.item, st.tf, st.prefs);
    });

    canvas.addEventListener("mouseleave", () => {
      dragging = false;
      canvas.style.cursor = "crosshair";
      const st = canvas._chartCtx;
      if (st) drawChart(canvas, st.payload, st.item, st.tf, st.prefs, -1);
    });

    canvas.addEventListener("wheel", (e) => {
      const inLb = !!canvas.closest(".lightbox-chart-box");
      if (!inLb && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const st = canvas._chartCtx;
      if (!st || !canvas._viewState) return;
      const cur = canvas._viewState.visibleBars || 92;
      const next = Math.max(24, Math.min(240, Math.round(cur * (e.deltaY > 0 ? 1.14 : 0.88))));
      canvas._viewState.visibleBars = next;
      drawChart(canvas, st.payload, st.item, st.tf, st.prefs, -1);
    }, { passive: false });
  }

  async function mountCanvas(canvas, item, tf, prefs) {
    if (canvas._mounting || !canvas.isConnected) return;
    canvas._mounting = true;
    bindCanvas(canvas);
    try {
      if (item.market === "CRYPTO") {
        const snapshot = getBinanceSnapshot(item, tf);
        if (snapshot) drawChart(canvas, { ...snapshot, refreshing: Date.now() - snapshot.fetchedAt >= BINANCE_TTL }, item, tf, prefs);
        else drawChart(canvas, { candles: [], error: `載入 ${item.symbol} ${tf.toUpperCase()} 中…` }, item, tf, prefs);
      }
      const payload = await loadCandles(item, tf, prefs);
      if (canvas.isConnected) drawChart(canvas, payload, item, tf, prefs, -1);
    } finally { canvas._mounting = false; }
  }

  function redrawAllVisible(prefs) {
    document.querySelectorAll("canvas[data-kline]").forEach((c) => {
      if (c._chartCtx) {
        c._chartCtx.prefs = prefs;
        drawChart(c, c._chartCtx.payload, c._chartCtx.item, c._chartCtx.tf, prefs, -1);
      }
    });
  }

  return {
    DEFAULT_STOCK_PROXY,
    loadCandles,
    drawChart,
    mountCanvas,
    redrawAllVisible,
    computeSuddenVolumeFlags,
  };
})();
