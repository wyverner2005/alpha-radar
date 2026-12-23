/**
 * Alpha Radar V1.0 — Data-Driven SPA Controller
 * Fixed template driven completely by site/data/*.json produced by scripts/update_alpha_radar.py
 */
(function () {
  "use strict";

  const LS_PREFS_KEY = "alpha_radar_prefs_v1";
  const LS_FAVS_KEY = "alpha_radar_favs_v1";
  const LS_WATCH_KEY = "alpha_radar_study_list_v1";
  const LS_LOCAL_INTEL_KEY = "alpha_radar_local_intel_v1";

  const DEFAULT_PREFS = {
    webTheme: "dark",
    chartTheme: "dark",       // 'dark' (#292c35) | 'cream' (#FAF0E1)
    maType: "SMA",
    maPeriods: [30, 45, 60],
    showSuddenVol: true,
    mult1: 2.5,
    mult2: 5.0,
    timezone: "Asia/Taipei",
    chartHeight: 320,
    cardsPerRow: 1,
    chartLayout: "side",      // 'side' | 'stacked'
    chartView: "dual",        // 'dual' | 'single'
    wallMode: "research",     // 'quick' | 'research'
    visibleBars: 92,
    stockProxyUrl: window.AlphaKline.DEFAULT_STOCK_PROXY,
  };

  const state = {
    tab: "brief",
    data: {
      manifest: null,
      brief: null,
      opportunities: [],
      trendConfig: null,
      narratives: [],
      research: null,
      sources: [],
      history: null,
    },
    prefs: loadJSON(LS_PREFS_KEY, DEFAULT_PREFS),
    favs: new Set(loadJSON(LS_FAVS_KEY, [])),
    studyList: new Set(loadJSON(LS_WATCH_KEY, [])),
    localIntel: loadJSON(LS_LOCAL_INTEL_KEY, []),
    filters: {
      search: "",
      onlyFavs: false,
      market: "ALL",
      path: "ALL",
      stage: "ALL",
      theme: "ALL",
      sort: "priority",
      srcMarket: "ALL",
      srcPlatform: "ALL",
      srcAI: "ALL",
      srcVerif: "ALL",
      srcMinConf: 0,
      srcSymbol: "",
    },
    expandedSources: new Set(),
    scrollByTab: {},
    lightbox: {
      items: [],
      index: -1,
      mode: "dual", // 'dual' | 'large' | 'small'
      savedScrollY: 0,
    },
    observer: null,
  };

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return Array.isArray(fallback) ? [...fallback] : { ...fallback };
      const parsed = JSON.parse(raw);
      return Array.isArray(fallback) ? parsed : { ...fallback, ...parsed };
    } catch (_) {
      return Array.isArray(fallback) ? [...fallback] : { ...fallback };
    }
  }

  function savePrefs() {
    try { localStorage.setItem(LS_PREFS_KEY, JSON.stringify(state.prefs)); } catch (_) {}
  }

  function saveFavs() {
    try { localStorage.setItem(LS_FAVS_KEY, JSON.stringify([...state.favs])); } catch (_) {}
    document.getElementById("favCount").textContent = String(state.favs.size);
  }

  function saveStudyList() {
    try { localStorage.setItem(LS_WATCH_KEY, JSON.stringify([...state.studyList])); } catch (_) {}
  }

  function toast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtPct(v) {
    if (v == null || Number.isNaN(Number(v))) return "--";
    const n = Number(v);
    return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
  }

  function pctClass(v) {
    if (v == null || Number.isNaN(Number(v))) return "muted";
    return Number(v) >= 0 ? "pos" : "neg";
  }

  function tvUrl(tvSym) {
    return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym || "")}`;
  }

  function getPairTFs(item) {
    return item.market === "CRYPTO" ? ["4h", "30m"] : ["1d", "1h"];
  }

  function applyThemeAndCSSVars() {
    state.prefs.webTheme = "dark";
    document.documentElement.setAttribute("data-theme", "dark");
    const themeBtn = document.getElementById("themeToggleBtn");
    if (themeBtn) {
      themeBtn.textContent = state.prefs.chartTheme === "cream" ? "K線：淺色" : "K線：深色";
      themeBtn.setAttribute("aria-pressed", String(state.prefs.chartTheme === "cream"));
    }
    document.documentElement.style.setProperty("--chart-h", `${state.prefs.chartHeight || 320}px`);
    state.prefs.cardsPerRow = 1;
    document.documentElement.style.setProperty("--wall-cols", "1");
  }

  async function fetchAllData() {
    const [manifest, brief, opps, narratives, research, sources, history] = await Promise.all([
      fetch("../data/manifest.json").then((r) => r.json()),
      fetch("../data/brief_latest.json").then((r) => r.json()),
      fetch("../data/opportunities.json").then((r) => r.json()),
      fetch("../data/narratives.json").then((r) => r.json()),
      fetch("../data/research.json").then((r) => r.json()),
      fetch("../data/sources.json").then((r) => r.json()),
      fetch("../data/history.json").then((r) => r.json()),
    ]);
    state.data.manifest = manifest;
    state.data.brief = brief;
    state.data.opportunities = opps.items || [];
    state.data.trendConfig = opps.trend_config || null;
    state.data.narratives = narratives.items || [];
    state.data.research = research;
    state.data.sources = [...state.localIntel, ...(sources.items || [])];
    state.data.history = history;

    // Populate Date Switcher
    const sel = document.getElementById("dateSelect");
    const dates = manifest.available_brief_dates || [brief.brief_date];
    sel.innerHTML = dates.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join("");
    sel.value = brief.brief_date;
    syncDateControls();

    const fm = document.getElementById("footerMeta");
    if (fm && manifest) {
      fm.textContent = `最新同步 ${manifest.generated_at_tst} · 台股 ${manifest.market_radar_dates?.tw || "--"} / 美股 ${manifest.market_radar_dates?.us || "--"} · 僅供研究，不含付費原文或私人憑證`;
    }
  }

  let dateRequest = 0;
  function syncDateControls() {
    const dates = [...(state.data.manifest?.available_brief_dates || [])].sort();
    const current = state.data.brief?.brief_date;
    const i = dates.indexOf(current);
    const sel = document.getElementById("dateSelect");
    if (current) sel.value = current;
    document.getElementById("datePrev").disabled = i <= 0;
    document.getElementById("dateNext").disabled = i < 0 || i >= dates.length - 1;
  }
  function stepBriefDate(step) {
    const dates = [...(state.data.manifest?.available_brief_dates || [])].sort();
    const i = dates.indexOf(state.data.brief?.brief_date) + step;
    if (i >= 0 && i < dates.length) switchBriefDate(dates[i]);
  }
  async function switchBriefDate(dateStr) {
    const request = ++dateRequest;
    try {
      const path = dateStr === state.data.manifest?.latest_brief_date
        ? "../data/brief_latest.json" : `../data/briefs/${encodeURIComponent(dateStr)}.json`;
      const r = await fetch(path);
      if (!r.ok) throw new Error("找不到該日期報告");
      const brief = await r.json();
      if (request !== dateRequest) return;
      state.data.brief = brief;
      syncDateControls();
      if (state.tab === "brief") { render(); window.scrollTo(0,0); }
      else switchTab("brief");
    } catch (_) {
      if (request !== dateRequest) return;
      syncDateControls();
      toast(`尚無 ${dateStr} 的歷史報告`);
    }
  }

  // ================= Lazy K-Line Mounting (IntersectionObserver) =================
  function setupKlineObserver() {
    if (state.observer) state.observer.disconnect();
    const oppMap = new Map(state.data.opportunities.map((o) => [o.id, o]));

    state.observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const canvas = entry.target;
          state.observer.unobserve(canvas);
          const item = oppMap.get(canvas.dataset.oppId);
          const tf = canvas.dataset.tf;
          if (item && tf) window.AlphaKline.mountCanvas(canvas, item, tf, state.prefs);
        });
      },
      { rootMargin: "240px 0px" }
    );

    document.querySelectorAll("canvas[data-kline='1']").forEach((c) => state.observer.observe(c));
  }

  function renderKlinePairHTML(item) {
    const [tfLarge, tfSmall] = getPairTFs(item);
    const isStacked = state.prefs.chartLayout === "stacked" || window.innerWidth <= 720;
    const isSingle = state.prefs.chartView === "single";
    const cls = `kline-pair ${isSingle ? "single" : isStacked ? "stacked" : ""}`;
    const creamCls = state.prefs.chartTheme === "cream" ? "cream-chart" : "";
    const tfs = isSingle ? [tfLarge] : [tfLarge, tfSmall];

    return `
      <div class="${cls}">
        ${tfs.map((tf) => `
          <div class="kline-box ${creamCls}" data-open-lb="${esc(item.id)}" data-tf="${esc(tf)}" title="雙擊放大 K 線，拖曳可平移，Ctrl+滾輪縮放">
            <canvas data-kline="1" data-opp-id="${esc(item.id)}" data-tf="${esc(tf)}"></canvas>
            <span class="kline-tf-badge">${esc(tf.toUpperCase())}</span>
          </div>
        `).join("")}
      </div>
    `;
  }

  function isNumeric(v) { return v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)); }
  function valueText(v, suffix = "") { return isNumeric(v) ? esc(v) + suffix : "—"; }
  function signedText(v, suffix = "") { return isNumeric(v) ? (Number(v) > 0 ? "+" : "") + esc(v) + suffix : "—"; }
  function meter(v, cls) {
    if (!isNumeric(v)) return '<span class="ar-meter unavailable" aria-label="無資料"></span>';
    return `<span class="ar-meter ${cls}" aria-hidden="true"><i style="width:${Math.max(0,Math.min(100,Number(v)))}%"></i></span>`;
  }
  function renderThemeOverview(list, archive = false) {
    if (!list.length) return "";
    const rows = [...list].sort((a,b) => (isNumeric(b.quant_metrics?.rs_delta_5d) ? Number(b.quant_metrics.rs_delta_5d) : -Infinity) - (isNumeric(a.quant_metrics?.rs_delta_5d) ? Number(a.quant_metrics.rs_delta_5d) : -Infinity));
    const maxDelta = Math.max(1,...rows.map(n => isNumeric(n.quant_metrics?.rs_delta_5d) ? Math.abs(Number(n.quant_metrics.rs_delta_5d)) : 0));
    const stage = {emerging:"萌芽",accelerating:"加速",leading:"領先",broadening:"擴散",cooling:"降溫"};
    return `<section class="section-block ar-overview"><div class="section-header"><h2 class="section-title">族群動能量表</h2><span class="muted ar-small">按 5 日 RS 變化排序 · 點題材看圖牆</span></div>
      <div class="data-table-wrap"><table class="data-table ar-theme-table"><thead><tr><th>題材／階段</th><th>RS 均值</th><th>5日 RS Δ</th><th>站上 50MA</th><th>成交額占比 Δ</th></tr></thead><tbody>
      ${rows.map(n => { const q=n.quant_metrics||{}, d=Number(q.rs_delta_5d), valid=isNumeric(q.rs_delta_5d);
        return `<tr><td><button class="ar-theme-link" data-open-theme="${esc(n.name)}">${esc(n.name)}</button><span class="ar-small muted">${esc(stage[n.heat_stage]||n.heat_stage||"—")}</span></td>
        <td><div class="ar-value">${valueText(q.avg_rs)}</div>${meter(q.avg_rs,"rs")}</td>
        <td><div class="ar-value ${valid && d>0?"pos":valid&&d<0?"neg":""}">${signedText(q.rs_delta_5d)}</div><div class="ar-delta">${valid?`<i class="${d<0?"down":"up"}" style="width:${Math.abs(d)/maxDelta*50}%;${d<0?"right":"left"}:50%"></i>`:""}</div></td>
        <td><div class="ar-value">${valueText(q.breadth_above_50ma_pct,"%")}</div>${meter(q.breadth_above_50ma_pct,"breadth")}</td>
        <td class="mono ${Number(q.turnover_share_delta_5d)>0?"pos":Number(q.turnover_share_delta_5d)<0?"neg":""}">${signedText(q.turnover_share_delta_5d,"%")}</td></tr>`;
      }).join("")}</tbody></table></div>
      <div class="muted ar-small ar-footnote">成交額占比變化不是實際淨資金流；無資料以「—」呈現。5日 RS 條長按本表最大絕對變化縮放。</div></section>`;
  }
  function renderStockMeters(o) {
    const tags = o.source_tags || [], demo = tags.filter(s=>s.is_demo===true).length, actual = tags.filter(s=>s.is_demo===false).length;
    const d = o.trend_metrics?.dist_ma30_pct, threshold=state.data.trendConfig?.stage_thresholds?.overextended_ma30_pct, over=isNumeric(d)&&isNumeric(threshold)&&Number(d)>Number(threshold);
    const intelNote = demo ? `含 ${demo} 則展示樣本 · ${actual} 則非展示` : tags.length ? `${tags.length} 則來源明細` : "無來源明細";
    return `<div class="ar-stock-meters">
      <div class="ar-score"><span class="ar-small muted">偏好走勢 /100</span><div class="ar-value">${valueText(o.trend_score)}</div>${meter(o.trend_score,"trend")}</div>
      <div class="ar-score"><span class="ar-small muted">RS /100</span><div class="ar-value">${valueText(o.rs)} <small class="${Number(o.rs_d20)>0?"pos":Number(o.rs_d20)<0?"neg":"muted"}">${isNumeric(o.rs_d20)?signedText(o.rs_d20):""}</small></div>${meter(o.rs,"rs")}</div>
      <div class="ar-score"><span class="ar-small muted">情報強度 /100</span><div class="ar-value">${valueText(o.intel_strength)}</div>${meter(o.intel_strength,demo?"demo":"intel")}<span class="ar-small ${demo?"warn":"muted"}">${esc(intelNote)}</span></div>
      <div class="ar-score"><span class="ar-small muted">MA30 乖離</span><div class="ar-value ${over?"warn":""}">${signedText(d,"%")}</div><span class="ar-small ${over?"warn":"muted"}">${over?"超過設定門檻":isNumeric(d)?"結構距離":"無資料"}</span></div>
      </div>`;
  }
  // ================= 01｜Daily Brief 市場五分鐘 =================
  function renderBrief() {
    const b = state.data.brief;
    if (!b) return `<div class="loading-box">尚無每日報告資料</div>`;
    const historical = b.brief_date !== (state.data.manifest?.latest_brief_date || b.brief_date);
    const oppMap = new Map(state.data.opportunities.map((o) => [o.id, o]));

    const stageLabels = [
      ["emerging", "🌱 新興題材"],
      ["accelerating", "🔥 加速升溫"],
      ["leading", "🏆 持續領先"],
      ["broadening", "🌊 板塊擴散"],
      ["cooling", "❄️ 開始降溫"],
    ];

    const envKeys = [
      ["CRYPTO", "Crypto 加密貨幣", "crypto"],
      ["TW", "台股 TW", "tw"],
      ["US", "美股 US", "us"],
    ];

    return `
      <div class="editorial-container">
        <section class="brief-hero">
          <div class="hero-eyebrow">
            <span class="eyebrow-tag">每日市場五分鐘 · ${esc(b.brief_date)} · ${historical ? "歷史快照" : "最新簡報"}</span>
            <span class="mono" style="font-size:11.5px;">更新時間 ${esc(b.generated_at)} ${b.is_demo_enriched ? " · 含展示測試情報樣本" : ""}</span>
          </div>
          <h1 class="hero-headline">${esc(b.headline)}</h1>
          <details class="ar-details hero-details"><summary>展開完整市場摘要</summary><p class="hero-summary">${esc(b.summary_paragraph)}</p></details>
          <div class="hero-actions">
            <button class="hero-btn" id="copyBriefBtn">📋 複製市場五分鐘全文</button>
            <button class="hero-btn" id="copyTvBriefBtn">📈 複製今日觀察 TradingView 清單</button>
            <button class="hero-btn hero-primary" data-goto-tab="wall">${historical ? "前往最新機會圖牆" : "進入機會圖牆"} (${state.data.opportunities.length} 檔) →</button>
          </div>
        </section>

        <section class="kpi-grid" aria-label="今日關鍵數字">
          ${(b.key_numbers || []).map((k) => `
            <article class="kpi-card">
              <div class="kpi-label">${esc(k.label)}</div>
              <div class="kpi-val">${esc(k.value)}</div>
              <div class="kpi-delta ${k.tone === "positive" ? "pos" : k.tone === "negative" ? "neg" : "warn"}">${esc(k.delta)}</div>
              <div class="kpi-ctx">${esc(k.context)}</div>
            </article>
          `).join("")}
        </section>

        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">今日市場環境</h2>
          </div>
          <div class="env-grid">
            ${envKeys.map(([k, label, pillCls]) => {
              const e = (b.market_environment || {})[k] || {};
              return `
                <article class="soft-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
                    <span class="market-pill ${pillCls}">${label}</span>
                    <strong style="font-size:12.5px;">${esc(e.status || "--")}</strong>
                  </div>
                  <details class="ar-details"><summary>市場說明</summary><p style="margin:0 0 8px;font-size:13.5px;">${esc(e.summary || "")}</p></details>
                  <div class="mono muted" style="font-size:11.5px;">${esc(e.metrics || "")}</div>
                </article>
              `;
            }).join("")}
          </div>
        </section>

        ${historical ? "" : renderThemeOverview(state.data.narratives)}
        <details class="section-block ar-details ar-stage-details">
          <summary>市場敘事階段</summary><div class="section-header">
            <h2 class="section-title">正在形成的市場敘事</h2>
            <span class="muted" style="font-size:12.5px;">點擊題材前往最新相關個股圖牆</span>
          </div>
          <div class="narrative-stages">
            ${stageLabels.map(([key, title]) => {
              const list = (b.emerging_narratives || {})[key] || [];
              return `
                <div class="stage-col">
                  <div class="stage-col-head">${title} (${list.length})</div>
                  ${list.length ? list.map((n) => `
                    <button class="theme-chip-btn" data-open-theme="${esc(n.name)}">
                      <div class="theme-chip-name">${esc(n.name)}</div>
                      <div class="theme-chip-meta">RS ${n.avg_rs ?? "--"} · Δ5d ${n.rs_delta_5d != null ? (n.rs_delta_5d >= 0 ? "+" : "") + n.rs_delta_5d : "--"} · 來源 ${n.sources}</div>
                    </button>
                  `).join("") : `<div class="muted" style="font-size:12px;">今日無新增</div>`}
                </div>
              `;
            }).join("")}
          </div>
        </details>

        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">${historical ? "當日優先觀察快照" : "今日優先觀察"}</h2>
            <button class="btn btn-sm" data-goto-tab="wall">前往${historical ? "最新" : "完整"}機會圖牆 →</button>
          </div>
          ${historical ? `<p class="muted ar-small">只顯示保存於當日簡報的快照；未封存歷史雙週期 K 線，不以最新圖表代替。</p>` : ""}
          <div class="wall-grid" style="--wall-cols: 1;">
            ${(b.priority_watch || []).map((pw) => {
              if (historical) return `<article class="soft-card ar-archive-row"><strong>${esc(pw.symbol)} ${esc(pw.company_name)}</strong><span>${esc(pw.trend_stage || "—")}</span><span>走勢 ${valueText(pw.trend_score)} · RS ${valueText(pw.rs)}</span><details class="ar-details"><summary>當日關注理由</summary><p>${esc(pw.why_today)}</p></details></article>`;
              const full = oppMap.get(pw.id);
              if (!full) return "";
              return renderOppCard(full, true);
            }).join("")}
          </div>
        </section>

        <details class="section-block ar-details ar-stage-details"><summary>展開多空觀點</summary>
          <div class="section-header">
            <h2 class="section-title">多空觀點</h2>
          </div>
          <div class="dual-col">
            <div class="thesis-box bull">
              <h3 style="margin:0 0 12px;font-size:15px;" class="pos">▲ 偏多證據與支撐</h3>
              ${((b.bull_bear_views || {}).bullish || []).map((v) => `
                <div class="thesis-item">
                  <span class="fact-badge ${v.type === "客觀事實" ? "fact" : "infer"}">${esc(v.type)}</span>${esc(v.text)}
                </div>
              `).join("")}
            </div>
            <div class="thesis-box bear">
              <h3 style="margin:0 0 12px;font-size:15px;" class="neg">▼ 風險、反方觀點與背離</h3>
              ${((b.bull_bear_views || {}).bearish || []).map((v) => `
                <div class="thesis-item">
                  <span class="fact-badge ${v.type === "客觀事實" ? "fact" : "infer"}">${esc(v.type)}</span>${esc(v.text)}
                </div>
              `).join("")}
            </div>
          </div>
        </details>

        <section class="section-block dual-col">
          <div class="soft-card">
            <div class="section-header" style="margin-bottom:8px;">
              <h2 class="section-title" style="font-size:16px;">接下來觀察什麼（可驗證事項）</h2>
            </div>
            <ol style="margin:0;padding-left:20px;display:flex;flex-direction:column;gap:8px;font-size:13.5px;">
              ${(b.next_observations || []).map((x) => `<li>${esc(x)}</li>`).join("")}
            </ol>
          </div>
          <div class="soft-card tinted">
            <div class="section-header" style="margin-bottom:8px;">
              <h2 class="section-title" style="font-size:16px;">昨日情報追蹤（實質變化）</h2>
            </div>
            <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:8px;font-size:13.5px;">
              ${(b.yesterday_delta || []).map((d) => `<li><strong>${esc(d.category)}：</strong>${esc(d.change)}</li>`).join("")}
            </ul>
          </div>
        </section>

        <section class="soft-card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
            <strong style="font-size:13px;">跨 AI 情報來源即時健康狀態（單一來源缺失時系統自動降級運行）</strong>
            <span class="muted mono" style="font-size:11.5px;">綠=正式同步 · 紫=展示樣本 · 橘=今日待更新</span>
          </div>
          <div class="health-strip">
            ${(b.source_health || []).map((s) => `
              <span class="health-pill" title="${esc(s.note)} | 最後更新: ${esc(s.last_updated || '尚未更新')}">
                <span class="dot ${s.status === "OK" ? "ok" : s.status === "DEMO" ? "demo" : "missing"}"></span>
                <span>${esc(s.name)}</span>
                <span class="mono muted">(${s.count})</span>
              </span>
            `).join("")}
          </div>
        </section>
      </div>
    `;
  }

  // ================= 02｜Opportunity Wall 機會圖牆 =================
  function getFilteredOpportunities() {
    const q = state.filters.search.trim().toLowerCase();
    let list = state.data.opportunities.filter((o) => {
      if (state.filters.onlyFavs && !state.favs.has(o.id)) return false;
      if (state.filters.market !== "ALL" && o.market !== state.filters.market) return false;
      if (state.filters.path !== "ALL" && o.path_type !== state.filters.path) return false;
      if (state.filters.stage !== "ALL" && o.trend_stage !== state.filters.stage) return false;
      if (state.filters.theme !== "ALL" && !(o.themes || []).includes(state.filters.theme)) return false;
      if (q) {
        const hay = `${o.symbol} ${o.company_name} ${o.sector} ${(o.themes || []).join(" ")} ${o.why_today} ${(o.source_tags || []).map((s) => s.account + " " + s.title).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (state.filters.sort === "trend") {
      list.sort((a, b) => (b.trend_score || 0) - (a.trend_score || 0));
    } else if (state.filters.sort === "rs") {
      list.sort((a, b) => (b.rs || -1) - (a.rs || -1));
    } else if (state.filters.sort === "intel") {
      list.sort((a, b) => (b.intel_strength || 0) - (a.intel_strength || 0));
    }
    return list;
  }

  function renderOppCard(o, forceCompact = false) {
    const isQuick = state.prefs.wallMode === "quick" && !forceCompact;
    const isFav = state.favs.has(o.id);
    const inStudy = state.studyList.has(o.id);
    const mktCls = o.market === "TW" ? "tw" : o.market === "US" ? "us" : "crypto";
    const stageBroken = o.trend_stage === "結構破壞";
    const activeExp = state.expandedSources.has(o.id);

    const rsText = o.rs != null ? `RS ${o.rs}${o.rs_d20 != null ? ` (${o.rs_d20 >= 0 ? "+" : ""}${o.rs_d20})` : ""}` : "RS --";
    const sv = o.trend_metrics?.recent_sudden_vol_level > 0 ? `⚡${o.trend_metrics.recent_sudden_vol_ratio}x` : "";

    return `
      <article class="opp-card ${isQuick ? "quick-scan" : ""} ${o.is_case_study ? "case-study" : ""}" data-card-id="${esc(o.id)}">
        <!-- Row 1: Favorite | Symbol | Name | Trend Score | RS | Intel Strength | TV -->
        <div class="opp-row1">
          <div class="opp-id-group">
            <button class="star-btn ${isFav ? "active" : ""}" data-toggle-fav="${esc(o.id)}" title="收藏標的">${isFav ? "★" : "☆"}</button>
            <span class="market-pill ${mktCls}">${esc(o.market)}</span>
            <span class="opp-symbol">${esc(o.symbol)}</span>
            <span class="opp-name">${esc(o.company_name)}</span>
            ${o.is_case_study ? `<span class="fact-badge infer">代表研究案例</span>` : ""}
            ${o.price != null ? `<span class="mono" style="font-size:13px;font-weight:700;">${o.price} <span class="${pctClass(o.ret_1d)}">${fmtPct(o.ret_1d)}</span></span>` : ""}
          </div>
          <div class="metrics-cluster">
            <span class="stage-badge ${stageBroken ? "broken" : ""}">${esc(o.trend_stage)}</span>

            ${sv ? `<span class="metric-chip" style="color:var(--warn);" title="近期日線突兀量 (vol/prevVol)">${sv}</span>` : ""}
            <a class="btn btn-sm" href="${tvUrl(o.tv_symbol)}" target="_blank" rel="noopener" title="在 TradingView 開啟">TV ↗</a>
          </div>
        </div>

        <!-- Row 2: Sector | Concept Themes | Path | First Seen Date -->
        <div class="opp-row2">
          <span>板塊：<strong>${esc(o.sector || "--")}</strong></span>
          <span>·</span>
          ${(o.themes || []).length
            ? o.themes.map((t) => `<button class="tag-pill" data-open-theme="${esc(t)}">#${esc(t)}</button>`).join("")
            : `<span class="tag-pill">純技術路徑掃描</span>`}
          <span>·</span>
          <span class="mono">首次發現 ${esc(o.first_seen_date || "--")}</span>
          ${o.path_type === "pure_technical" ? `<span class="fact-badge fact">純技術入選</span>` : ""}
        </div>

        <!-- Row 3: Why Watch Today -->
        ${renderStockMeters(o)}

        <!-- Charts first: price structure before research details -->
        ${renderKlinePairHTML(o)}
        <details class="ar-details"><summary>今日關注理由</summary><div class="why-box">${esc(o.why_today)}</div></details>

        <!-- Row 4: Source Tags (click to expand summary, timestamps, original URL) -->
        ${(o.source_tags || []).length ? `
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
            <button class="btn btn-sm" data-expand-src="${esc(o.id)}">${activeExp ? "收合來源" : "情報來源 · "+o.source_tags.length+" 則"} ${activeExp?"▲":"▼"}</button>
          </div>
          ${activeExp ? `
            <div class="source-drawer">
              ${o.source_tags.map((s) => `
                <div style="padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid var(--border);">
                  <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <strong>${esc(s.title)}</strong>
                    <span class="mono muted" style="font-size:11px;">${esc(String(s.published_at || "").slice(0, 10))} · ${s.access_level === "summary_only" ? "訂閱合規摘要" : "公開來源"}</span>
                  </div>
                  <p style="margin:4px 0 6px;">${esc(s.summary)}</p>
                  ${s.media_meta?.timestamps?.length ? `
                    <div style="margin-bottom:5px;">
                      ${s.media_meta.timestamps.map((ts) => `
                        <a class="ts-chip" href="${esc(ts.jump_url || s.source_url)}" target="_blank" rel="noopener">▶ ${esc(ts.timecode)} ${esc(ts.topic)}</a>
                      `).join("")}
                    </div>
                  ` : ""}
                  ${s.source_url ? `<a href="${esc(s.source_url)}" target="_blank" rel="noopener" style="font-size:12px;color:var(--accent);">前往原始出處 ↗</a>` : `<span class="muted" style="font-size:11.5px;">來源連結缺失</span>`}
                </div>
              `).join("")}
            </div>
          ` : ""}
        ` : ""}

        <!-- Row 5 & 6: GPT & Gemini Independent Views + Bull/Bear/Pending (Research Mode) -->
        ${(o.gpt_view || o.gemini_view || o.bullish_thesis?.length || o.bearish_thesis?.length || o.pending_verifications?.length) ? `<details class="ar-details research-only"><summary>AI 研究 · 多空與待驗證</summary>` : ""}
        ${(o.gpt_view || o.gemini_view) ? `
          <div class="ai-views-grid research-only">
            ${o.gpt_view ? `
              <div class="ai-mini-card">
                <div class="ai-mini-head">GPT (Astra) 量化與結構 · ${esc(o.gpt_view.stance)}</div>
                <div>${esc(o.gpt_view.summary)}</div>
              </div>
            ` : ""}
            ${o.gemini_view ? `
              <div class="ai-mini-card">
                <div class="ai-mini-head">Gemini (G) 基本面與產業 · ${esc(o.gemini_view.stance)}</div>
                <div>${esc(o.gemini_view.summary)}</div>
              </div>
            ` : ""}
          </div>
        ` : ""}

        ${(o.bullish_thesis?.length || o.bearish_thesis?.length || o.pending_verifications?.length) ? `
          <div class="research-only" style="font-size:12.5px;display:flex;flex-direction:column;gap:4px;background:var(--surface-tint);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">
            ${o.bullish_thesis?.length ? `<div><strong class="pos">偏多：</strong>${esc(o.bullish_thesis.slice(0, 2).join("；"))}</div>` : ""}
            ${o.bearish_thesis?.length ? `<div><strong class="neg">反方：</strong>${esc(o.bearish_thesis.slice(0, 2).join("；"))}</div>` : ""}
            ${o.pending_verifications?.length ? `<div><strong class="warn">待驗證：</strong>${esc(o.pending_verifications.slice(0, 2).join("；"))}</div>` : ""}
          </div>
        ` : ""}

        ${(o.gpt_view || o.gemini_view || o.bullish_thesis?.length || o.bearish_thesis?.length || o.pending_verifications?.length) ? "</details>" : ""}
        <!-- Row 8: Card Action Bar -->
        <div class="opp-footer">
          <div class="filter-group">
            <button class="btn btn-sm" data-open-lb="${esc(o.id)}">🔍 放大雙圖</button>
            <button class="btn btn-sm ${inStudy ? "active" : ""}" data-toggle-study="${esc(o.id)}">${inStudy ? "✓ 已入研究清單" : "+ 研究清單"}</button>
            <button class="btn btn-sm" data-copy-tv="${esc(o.tv_symbol)}">複製 TV</button>
          </div>
          <div class="filter-group">
            <button class="btn btn-sm" data-view-sym-intel="${esc(o.symbol)}">歷史情報 (${o.intel_count})</button>
            ${o.themes?.[0] ? `<button class="btn btn-sm" data-open-theme="${esc(o.themes[0])}">看 ${esc(o.themes[0])} 族群</button>` : ""}
          </div>
        </div>
      </article>
    `;
  }

  function renderWall() {
    const items = getFilteredOpportunities();
    const themes = [...new Set(state.data.narratives.map((n) => n.name))];
    const stages = ["偏好走勢", "結構升級", "突破後回踩", "趨勢加速", "結構萌芽", "一般整理", "結構破壞"];

    return `
      <div class="wall-heading"><h1>機會圖牆</h1><span class="wall-count">${items.length} 檔 · 最新資料</span></div>
      <div class="ar-stage-counts">${stages.map(s=>{const n=items.filter(o=>o.trend_stage===s).length;return `<button class="ar-stage-count ${state.filters.stage===s?"selected":""}" data-stage-count="${esc(s)}" title="篩選${esc(s)}"><span>${esc(s)}</span><strong>${n}</strong>${meter(items.length?n/items.length*100:0,"trend")}</button>`}).join("")}</div>
      <div class="wall-toolbar">
        <div class="filter-group">
          ${["ALL", "TW", "US", "CRYPTO"].map((m) => `
            <button class="btn btn-sm ${state.filters.market === m ? "active" : ""}" data-wall-mkt="${m}">
              ${m === "ALL" ? "全部市場" : m === "TW" ? "台股 TW" : m === "US" ? "美股 US" : "Crypto"}
            </button>
          `).join("")}
          <select class="select-ctrl" id="wallPathSel" title="篩選發現路徑">
            <option value="ALL" ${state.filters.path === "ALL" ? "selected" : ""}>全部路徑</option>
            <option value="intel_plus_tech" ${state.filters.path === "intel_plus_tech" ? "selected" : ""}>情報＋技術共振</option>
            <option value="pure_technical" ${state.filters.path === "pure_technical" ? "selected" : ""}>純技術偏好走勢</option>
          </select>
          <select class="select-ctrl" id="wallStageSel" title="技術結構階段">
            <option value="ALL">全部結構階段</option>
            ${stages.map((s) => `<option value="${s}" ${state.filters.stage === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>
          <select class="select-ctrl" id="wallThemeSel" title="概念族群篩選">
            <option value="ALL">全部概念族群</option>
            ${themes.map((t) => `<option value="${esc(t)}" ${state.filters.theme === t ? "selected" : ""}>${esc(t)}</option>`).join("")}
          </select>
          <select class="select-ctrl" id="wallSortSel" title="排序依據">
            <option value="priority" ${state.filters.sort === "priority" ? "selected" : ""}>綜合優先</option>
            <option value="trend" ${state.filters.sort === "trend" ? "selected" : ""}>Trend Quality Score</option>
            <option value="rs" ${state.filters.sort === "rs" ? "selected" : ""}>RS 強度</option>
            <option value="intel" ${state.filters.sort === "intel" ? "selected" : ""}>情報強度</option>
          </select>
        </div>

        <div class="filter-group">
          <button class="btn btn-sm ${state.prefs.wallMode === "quick" ? "active" : ""}" id="toggleWallModeBtn">
            ${state.prefs.wallMode === "quick" ? "⚡ 快速掃圖模式" : "📖 完整研究模式"}
          </button>
          <button class="btn btn-sm" id="quickChartThemeBtn">
            ${state.prefs.chartTheme === "cream" ? "🎨 米黃色 K 線" : "🌙 深色 K 線"}
          </button>
          <button class="btn btn-sm" id="quickChartLayoutBtn">
            ${state.prefs.chartLayout === "stacked" ? "↕ 上下排列" : "↔ 雙圖並排"}
          </button>
          <button class="btn btn-sm" id="exportVisibleTvBtn">匯出 TradingView (${items.length})</button>
        </div>
      </div>

      ${state.filters.theme !== "ALL" ? `
        <div style="margin-bottom:12px;display:flex;align-items:center;gap:10px;">
          <span class="fact-badge infer">題材圖牆篩選：#${esc(state.filters.theme)}</span>
          <button class="btn btn-sm" id="clearThemeFilterBtn">✕ 清除題材篩選</button>
        </div>
      ` : ""}

      <div class="wall-grid">
        ${items.length ? items.map((o) => renderOppCard(o)).join("") : `<div class="soft-card muted">目前篩選條件無符合標的，請調整篩選條件或清除搜尋字詞。</div>`}
      </div>
    `;
  }

  // ================= 03｜Narrative 市場敘事 =================
  function renderNarratives() {
    const q = state.filters.search.trim().toLowerCase();
    const list = state.data.narratives.filter((n) => {
      if (!q) return true;
      const hay = `${n.name} ${n.en_name} ${n.description} ${n.related_sectors.join(" ")} ${JSON.stringify(n.symbols)}`.toLowerCase();
      return hay.includes(q);
    });

    const stageMap = {
      emerging: "🌱 新興題材",
      accelerating: "🔥 加速升溫",
      leading: "🏆 持續領先",
      broadening: "🌊 板塊擴散",
      cooling: "❄️ 開始降溫",
    };

    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">NARRATIVE</span>跨市場概念族群資料庫（${list.length} 個主題）</h2>
          <span class="muted" style="font-size:12.5px;">點擊任一題材「展開全族群雙週期圖牆」即可立即掃圖</span>
        </div>

        ${renderThemeOverview(list)}
        <div class="narrative-grid">
          ${list.map((n) => {
            const qm = n.quant_metrics || {};
            return `
              <article class="soft-card" style="display:flex;flex-direction:column;gap:10px;">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
                  <div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <h3 class="serif" style="margin:0;font-size:18px;">${esc(n.name)}</h3>
                      <span class="muted mono" style="font-size:11.5px;">${esc(n.en_name)}</span>
                      <span class="stage-badge">${stageMap[n.heat_stage] || n.heat_stage}</span>
                    </div>
                    <div class="muted" style="font-size:12px;margin-top:3px;">${esc(n.category)} · 首次 ${esc(n.first_seen_date)} · 更新 ${esc(n.last_updated_date)}</div>
                  </div>
                  <button class="btn btn-sm btn-primary" data-open-theme="${esc(n.name)}">展開圖牆 →</button>
                </div>

                <p style="margin:0;font-size:13px;color:var(--text-secondary);">${esc(n.description)}</p>

                <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;background:var(--surface-soft);padding:9px 10px;border-radius:9px;">
                  <div><div class="muted" style="font-size:11px;">族群平均 RS</div><div class="mono" style="font-weight:700;">${qm.avg_rs ?? "--"}</div></div>
                  <div><div class="muted" style="font-size:11px;">5日 RS 變化</div><div class="mono ${pctClass(qm.rs_delta_5d)}" style="font-weight:700;">${qm.rs_delta_5d != null ? (qm.rs_delta_5d >= 0 ? "+" : "") + qm.rs_delta_5d : "--"}</div></div>
                  <div><div class="muted" style="font-size:11px;">50MA 廣度</div><div class="mono" style="font-weight:700;">${qm.breadth_above_50ma_pct != null ? qm.breadth_above_50ma_pct + "%" : "--"}</div></div>
                  <div><div class="muted" style="font-size:11px;">獨立情報來源</div><div class="mono" style="font-weight:700;">${n.independent_sources_count} 個</div></div>
                </div>

                <div style="font-size:12.5px;display:flex;flex-direction:column;gap:4px;">
                  <div><strong>近 1/3/7/30 日情報：</strong><span class="mono">${n.intel_counts.d1} / ${n.intel_counts.d3} / ${n.intel_counts.d7} / ${n.intel_counts.d30}</span> · <strong>成交額占比 5日Δ：</strong><span class="mono">${qm.turnover_share_delta_5d ?? "--"}%</span></div>
                  <div><strong>上下游：</strong>上游 ${(n.upstream_downstream.upstream || []).join("、")} → 中游 ${(n.upstream_downstream.midstream || []).join("、")} → 下游 ${(n.upstream_downstream.downstream || []).join("、")}</div>
                  <div><strong>代表標的：</strong><span class="mono">${(n.representative_symbols || []).join(", ")}</span> ｜ <strong>待確認候選：</strong><span class="mono muted">${(n.unconfirmed_candidates || []).join(", ")}</span></div>
                  <div><strong>台股：</strong><span class="mono">${(n.symbols.TW || []).join(", ") || "--"}</span> ｜ <strong>美股：</strong><span class="mono">${(n.symbols.US || []).join(", ") || "--"}</span>${n.symbols.CRYPTO?.length ? ` ｜ <strong>Crypto：</strong><span class="mono">${n.symbols.CRYPTO.join(", ")}</span>` : ""}</div>
                </div>

                ${n.timeline?.length ? `
                  <div style="border-top:1px solid var(--border);padding-top:8px;font-size:12px;">
                    <strong>情報時間軸：</strong>
                    ${n.timeline.slice(0, 3).map((t) => `<div class="muted" style="margin-top:3px;"><span class="mono">${esc(t.date)}</span> [${esc(t.platform)}·${esc(t.account)}] ${esc(t.title)}</div>`).join("")}
                  </div>
                ` : ""}
              </article>
            `;
          }).join("")}
        </div>
      </div>
    `;
  }

  // ================= 04｜AI Research 市場研究 =================
  function renderResearch() {
    const r = state.data.research || {};
    const syn = r.synthesis || {};
    const gpt = r.gpt_latest;
    const gem = r.gemini_latest;

    const metricLabel = {
      actual_institutional_flow: "實際法人買賣超",
      turnover_share_change: "成交額占比變化",
      relative_strength_change: "相對強度變化",
      estimated_capital_attention: "推估資金關注度",
      fundamental_catalyst: "基本面催化劑",
    };

    const renderAgentCard = (rep, title, subtitle) => {
      if (!rep) {
        return `<article class="soft-card"><h3>${title}</h3><p class="muted">今日尚未匯入此 AI 研究報告，可點擊右上角「匯入外部研究 JSON」直接載入。</p></article>`;
      }
      return `
        <article class="soft-card" style="display:flex;flex-direction:column;gap:12px;">
          <div style="border-bottom:1px solid var(--border);padding-bottom:10px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <h3 class="serif" style="margin:0;font-size:18px;">${title}</h3>
              ${rep.is_demo ? `<span class="fact-badge demo">展示測試報告</span>` : `<span class="fact-badge fact">正式研究</span>`}
            </div>
            <div class="muted" style="font-size:12px;margin-top:3px;">${subtitle}</div>
            <div class="mono muted" style="font-size:11.5px;margin-top:4px;">資料日期 ${esc(rep.market_data_date)} · 分析時間 ${esc(rep.analyzed_at)} · 來源 ${(rep.sources_used || []).join(" / ")}</div>
          </div>

          <div>
            <strong style="font-size:14.5px;">${esc(rep.headline)}</strong>
            <p style="margin:6px 0 0;font-size:13.5px;color:var(--text-secondary);">${esc(rep.executive_summary)}</p>
          </div>

          <div>
            <strong style="font-size:13px;">板塊與指標判讀</strong>
            ${(rep.sector_insights || []).map((si) => `
              <div style="margin-top:7px;padding:9px 11px;border-radius:9px;background:var(--surface-soft);font-size:12.8px;">
                <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-bottom:3px;">
                  <strong>${esc(si.sector)} (${esc(si.market)})</strong>
                  <span class="fact-badge fact">${metricLabel[si.metric_category] || si.metric_category}</span>
                </div>
                <div>${esc(si.observation)}</div>
                ${si.counter_view ? `<div class="muted" style="margin-top:3px;">反方檢視：${esc(si.counter_view)}</div>` : ""}
              </div>
            `).join("")}
          </div>

          <div>
            <strong style="font-size:13px;">重點個股研究</strong>
            ${(rep.stock_theses || []).map((st) => `
              <div style="margin-top:7px;padding:9px 11px;border-radius:9px;border:1px solid var(--border);font-size:12.8px;">
                <div style="display:flex;justify-content:space-between;gap:6px;">
                  <strong><span class="mono">${esc(st.symbol)}</span> ${esc(st.company_name || "")}</strong>
                  <span class="stage-badge">${esc(st.stance)}</span>
                </div>
                <p style="margin:4px 0;">${esc(st.summary)}</p>
                <div class="muted" style="font-size:12px;">失效條件：${esc((st.invalidation_conditions || []).join("；"))}</div>
              </div>
            `).join("")}
          </div>
        </article>
      `;
    };

    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">AI RESEARCH</span>GPT × Gemini 獨立雙軌市場研究</h2>
          <button class="btn btn-primary btn-sm" id="importAiJsonBtn">📥 匯入外部 GPT / Gemini 研究 JSON</button>
        </div>

        <div class="soft-card tinted" style="margin-bottom:16px;font-size:13px;border-left:3px solid var(--accent);">
          <strong>指標紀律聲明：</strong>${esc(r.metric_discipline_note || "")}
        </div>

        <section class="soft-card" style="margin-bottom:18px;">
          <h3 class="serif" style="margin:0 0 10px;font-size:17px;">交叉整合判讀（先獨立產出，再比對共識與分歧）</h3>
          ${syn.missing_notice ? `<div class="fact-badge infer" style="margin-bottom:8px;">${esc(syn.missing_notice)}</div>` : ""}
          <div class="dual-col">
            <div>
              <strong class="pos">✓ 共同觀點</strong>
              <ul style="margin:6px 0 12px;padding-left:18px;font-size:13px;">${(syn.consensus || []).map((c) => `<li>${esc(c)}</li>`).join("") || `<li class="muted">尚無交集項目</li>`}</ul>
              <strong class="warn">? 尚待驗證事項</strong>
              <ul style="margin:6px 0 0;padding-left:18px;font-size:13px;">${(syn.pending_verifications || []).map((c) => `<li>${esc(c)}</li>`).join("") || `<li class="muted">--</li>`}</ul>
            </div>
            <div>
              <strong class="neg">⚡ 分歧與異常背離</strong>
              <ul style="margin:6px 0 12px;padding-left:18px;font-size:13px;">${(syn.divergences || []).map((c) => `<li>${esc(c)}</li>`).join("") || `<li class="muted">無重大分歧</li>`}</ul>
              <strong class="neg">✕ 原判斷失效條件</strong>
              <ul style="margin:6px 0 0;padding-left:18px;font-size:13px;">${(syn.invalidation_conditions || []).map((c) => `<li>${esc(c)}</li>`).join("") || `<li class="muted">--</li>`}</ul>
            </div>
          </div>
        </section>

        <div class="dual-col">
          ${renderAgentCard(gpt, "GPT (Astra) 獨立研究", "側重：相對強度、板塊輪動、市場廣度、技術結構、異常背離與反方觀點")}
          ${renderAgentCard(gem, "Gemini (G) 獨立研究", "側重：產業基本面、財報營收、上下游供應鏈、報價與政策催化劑")}
        </div>
      </div>
    `;
  }

  // ================= 05｜情報來源 (formerly Raw Data) =================
  function renderSources() {
    const q = state.filters.search.trim().toLowerCase();
    const platforms = [...new Set(state.data.sources.map((x) => x.source_platform))];
    const ais = [...new Set(state.data.sources.map((x) => x.reporter_ai))];

    const list = state.data.sources.filter((x) => {
      if (state.filters.srcMarket !== "ALL" && x.market !== state.filters.srcMarket) return false;
      if (state.filters.srcPlatform !== "ALL" && x.source_platform !== state.filters.srcPlatform) return false;
      if (state.filters.srcAI !== "ALL" && x.reporter_ai !== state.filters.srcAI) return false;
      if (state.filters.srcVerif !== "ALL" && x.verification_status !== state.filters.srcVerif) return false;
      if (Number(x.confidence || 0) < Number(state.filters.srcMinConf || 0)) return false;
      if (state.filters.srcSymbol) {
        const sMatch = x.symbol === state.filters.srcSymbol || (x.related_symbols || []).some((rs) => rs.symbol === state.filters.srcSymbol);
        if (!sMatch) return false;
      }
      if (q) {
        const hay = `${x.symbol} ${x.company_name} ${x.title} ${x.summary} ${x.source_account} ${x.source_platform} ${(x.themes || []).join(" ")} ${(x.sector || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">INTELLIGENCE SOURCES</span>情報來源資料庫（${list.length} 則去重紀錄）</h2>
          <button class="btn btn-primary btn-sm" id="manualPasteBtn">＋ 手動貼上素材／文章／Podcast／連結</button>
        </div>

        <div class="wall-toolbar">
          <div class="filter-group">
            <select class="select-ctrl" id="srcMktSel">
              <option value="ALL">全部市場</option>
              <option value="TW" ${state.filters.srcMarket === "TW" ? "selected" : ""}>TW 台股</option>
              <option value="US" ${state.filters.srcMarket === "US" ? "selected" : ""}>US 美股</option>
              <option value="CRYPTO" ${state.filters.srcMarket === "CRYPTO" ? "selected" : ""}>Crypto</option>
              <option value="CROSS_MARKET" ${state.filters.srcMarket === "CROSS_MARKET" ? "selected" : ""}>跨市場</option>
            </select>
            <select class="select-ctrl" id="srcPlatSel">
              <option value="ALL">全部平台</option>
              ${platforms.map((p) => `<option value="${esc(p)}" ${state.filters.srcPlatform === p ? "selected" : ""}>${esc(p)}</option>`).join("")}
            </select>
            <select class="select-ctrl" id="srcAiSel">
              <option value="ALL">全部 AI</option>
              ${ais.map((a) => `<option value="${esc(a)}" ${state.filters.srcAI === a ? "selected" : ""}>${esc(a)}</option>`).join("")}
            </select>
            <select class="select-ctrl" id="srcVerifSel">
              <option value="ALL">全部驗證狀態</option>
              <option value="verified" ${state.filters.srcVerif === "verified" ? "selected" : ""}>已驗證</option>
              <option value="partially_verified" ${state.filters.srcVerif === "partially_verified" ? "selected" : ""}>部分驗證</option>
              <option value="unverified" ${state.filters.srcVerif === "unverified" ? "selected" : ""}>待驗證</option>
              <option value="demo_fixture" ${state.filters.srcVerif === "demo_fixture" ? "selected" : ""}>展示測試樣本</option>
            </select>
            ${state.filters.srcSymbol ? `<button class="btn btn-sm active" id="clearSrcSymBtn">代號：${esc(state.filters.srcSymbol)} ✕</button>` : ""}
          </div>
          <div class="muted" style="font-size:12px;">訂閱來源僅公開自行歸納重點與原始連結；原始素材留存於私人 Drive</div>
        </div>

        <div style="display:flex;flex-direction:column;gap:12px;">
          ${list.length ? list.map((it) => {
            const oppMatch = state.data.opportunities.find((o) => o.symbol === it.symbol && o.market === it.market);
            return `
              <article class="soft-card" style="display:flex;flex-direction:column;gap:8px;">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <span class="market-pill ${it.market === "TW" ? "tw" : it.market === "US" ? "us" : "crypto"}">${esc(it.market)}</span>
                    <span class="tag-pill source-tag">${esc(it.source_platform)} · ${esc(it.source_account)}</span>
                    <span class="tag-pill">AI: ${esc(it.reporter_ai)}</span>
                    ${it.access_level === "summary_only" ? `<span class="fact-badge infer">訂閱重點摘要</span>` : ""}
                    ${it.is_demo ? `<span class="fact-badge demo">展示測試情報</span>` : ""}
                  </div>
                  <div class="mono muted" style="font-size:11.5px;">
                    發布 ${esc(String(it.published_at || "").slice(0, 10))} · 首次發現 ${esc(String(it.first_seen_at || "").slice(0, 10))} · 可信度 ${Math.round((it.confidence || 0) * 100)}%
                  </div>
                </div>

                <h3 style="margin:0;font-size:15.5px;">${esc(it.title)}</h3>
                <p style="margin:0;font-size:13.5px;color:var(--text-secondary);">${esc(it.summary)}</p>

                ${it.media_meta?.timestamps?.length ? `
                  <div>
                    <span class="muted" style="font-size:12px;">Podcast / YouTube 重點時間戳記：</span><br>
                    ${it.media_meta.timestamps.map((ts) => `
                      <a class="ts-chip" href="${esc(ts.jump_url || it.source_url)}" target="_blank" rel="noopener">▶ ${esc(ts.timecode)} ${esc(ts.topic)}</a>
                    `).join("")}
                  </div>
                ` : ""}

                ${it.ai_extension ? `<div style="font-size:12.5px;padding:7px 10px;border-radius:8px;background:var(--surface-soft);"><strong>AI 獨立延伸研究：</strong>${esc(it.ai_extension)}</div>` : ""}

                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding-top:6px;border-top:1px solid var(--border);font-size:12.5px;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    ${it.symbol ? `<button class="btn btn-sm" data-view-sym-intel="${esc(it.symbol)}">${esc(it.symbol)} ${esc(it.company_name || "")}</button>` : ""}
                    ${(it.related_symbols || []).map((rs) => `<span class="tag-pill mono">${esc(rs.symbol)} ${esc(rs.company_name || "")}</span>`).join("")}
                    ${(it.themes || []).map((t) => `<button class="tag-pill" data-open-theme="${esc(t)}">#${esc(t)}</button>`).join("")}
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    ${oppMatch ? `<button class="btn btn-sm btn-primary" data-open-lb="${esc(oppMatch.id)}">📊 直接看雙週期 K 線</button>` : ""}
                    ${it.source_url ? `<a class="btn btn-sm" href="${esc(it.source_url)}" target="_blank" rel="noopener">原始連結 ↗</a>` : `<span class="muted">無原始連結</span>`}
                  </div>
                </div>
              </article>
            `;
          }).join("") : `<div class="soft-card muted">無符合條件的情報紀錄。</div>`}
        </div>
      </div>
    `;
  }

  // ================= 06｜History 歷史追蹤 =================
  function renderHistory() {
    const h = state.data.history || {};
    const st = h.summary_stats || {};
    const recs = h.records || [];

    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">HISTORY VERIFICATION</span>不可回溯覆寫・首次發現歷史驗證</h2>
        </div>

        <div class="soft-card tinted" style="margin-bottom:16px;font-size:13px;border-left:3px solid var(--gold);">
          <strong>研究紀律與防偏誤機制：</strong>${esc(h.methodology_note || "")}
        </div>

        <section class="kpi-grid">
          <article class="kpi-card">
            <div class="kpi-label">累計首次發現追蹤</div>
            <div class="kpi-val">${st.total_records ?? 0}</div>
            <div class="kpi-ctx">含成功與結構破壞案例（零倖存者偏誤）</div>
          </article>
          <article class="kpi-card">
            <div class="kpi-label">發現後 5 日平均報酬</div>
            <div class="kpi-val ${pctClass(st.avg_ret_5d)}">${fmtPct(st.avg_ret_5d)}</div>
            <div class="kpi-ctx">Walk-Forward 真實收盤價計算</div>
          </article>
          <article class="kpi-card">
            <div class="kpi-label">發現後 20 日平均報酬</div>
            <div class="kpi-val ${pctClass(st.avg_ret_20d)}">${fmtPct(st.avg_ret_20d)}</div>
            <div class="kpi-ctx">20 日勝率：${st.win_rate_20d_pct != null ? st.win_rate_20d_pct + "%" : "--"}</div>
          </article>
          <article class="kpi-card">
            <div class="kpi-label">保留結構破壞／失效案例</div>
            <div class="kpi-val neg">${st.broken_or_failed_count ?? 0}</div>
            <div class="kpi-ctx">完整保存失敗樣本供參數校準</div>
          </article>
        </section>

        <div class="data-table-wrap" style="margin-bottom:20px;">
          <table class="data-table">
            <thead>
              <tr>
                <th>標的</th>
                <th>題材／板塊</th>
                <th>首次發現日 & 價格</th>
                <th>里程碑（情報 / 偏好 / 突兀量 / 破壞）</th>
                <th>1D / 3D / 5D</th>
                <th>10D / 20D</th>
                <th>MFE / MAE</th>
                <th>相對大盤 20D</th>
                <th>結果</th>
              </tr>
            </thead>
            <tbody>
              ${recs.map((r) => `
                <tr>
                  <td>
                    <strong class="mono">${esc(r.symbol)}</strong> ${esc(r.company_name)}
                    <div class="muted mono" style="font-size:11px;">${esc(r.market)}</div>
                  </td>
                  <td>${esc(r.theme || "--")}</td>
                  <td class="mono">${esc(r.discovery_date)}<br><span class="muted">${r.discovery_price ?? "--"}</span></td>
                  <td class="mono" style="font-size:11.5px;">
                    情報: ${esc(r.first_intel_at || "--")}<br>
                    偏好: ${esc(r.first_preferred_trend_at || "--")}<br>
                    突兀量: ${esc(r.first_sudden_vol_at || "--")}<br>
                    ${r.breakdown_at ? `<span class="neg">破壞: ${esc(r.breakdown_at)}</span>` : "破壞: --"}
                  </td>
                  <td class="mono" style="font-size:12px;">
                    <span class="${pctClass(r.ret_1d)}">${fmtPct(r.ret_1d)}</span><br>
                    <span class="${pctClass(r.ret_3d)}">${fmtPct(r.ret_3d)}</span><br>
                    <span class="${pctClass(r.ret_5d)}">${fmtPct(r.ret_5d)}</span>
                  </td>
                  <td class="mono" style="font-size:12px;">
                    <span class="${pctClass(r.ret_10d)}">${fmtPct(r.ret_10d)}</span><br>
                    <strong class="${pctClass(r.ret_20d)}">${fmtPct(r.ret_20d)}</strong>
                  </td>
                  <td class="mono" style="font-size:12px;">
                    <span class="pos">${fmtPct(r.mfe_pct)}</span><br>
                    <span class="neg">${fmtPct(r.mae_pct)}</span>
                  </td>
                  <td class="mono ${pctClass(r.rel_bench_20d)}">${fmtPct(r.rel_bench_20d)}</td>
                  <td>
                    <span class="stage-badge ${r.outcome_status === "broken" || r.outcome_status === "failed" ? "broken" : ""}">${esc(r.outcome_status)}</span>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>

        <section class="soft-card">
          <h3 class="serif" style="margin:0 0 10px;font-size:16px;">各情報來源領先性歸因追蹤（累積實盤樣本自動統計）</h3>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>情報來源</th><th>收錄則數</th><th>領先／落後驗證狀態</th></tr></thead>
              <tbody>
                ${(h.source_attribution || []).map((a) => `
                  <tr><td><strong>${esc(a.source)}</strong></td><td class="mono">${a.records_count}</td><td class="muted">${esc(a.status)}</td></tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;
  }

  // ================= Lightbox (Dual/Single + Keyboard Arrow Nav) =================
  function openLightbox(oppId, forcedMode = "dual") {
    const visible = state.tab === "wall" ? getFilteredOpportunities() : state.data.opportunities;
    const idx = visible.findIndex((o) => o.id === oppId);
    if (idx < 0) return;

    state.lightbox.savedScrollY = window.scrollY;
    state.lightbox.items = visible;
    state.lightbox.index = idx;
    state.lightbox.mode = forcedMode;
    document.getElementById("lightboxBackdrop").classList.add("open");
    renderLightbox();
  }

  function closeLightbox() {
    state.lightbox.index = -1;
    document.getElementById("lightboxBackdrop").classList.remove("open");
    window.scrollTo({ top: state.lightbox.savedScrollY || 0, behavior: "instant" });
  }

  async function renderLightbox() {
    const item = state.lightbox.items[state.lightbox.index];
    if (!item) return;
    const [tfLarge, tfSmall] = getPairTFs(item);
    const tfs = state.lightbox.mode === "large" ? [tfLarge] : state.lightbox.mode === "small" ? [tfSmall] : [tfLarge, tfSmall];
    const creamCls = state.prefs.chartTheme === "cream" ? "cream-chart" : "";

    document.getElementById("lightboxHeading").innerHTML = `
      <span class="mono">${esc(item.symbol)}</span> ${esc(item.company_name)}
      <span class="muted" style="font-size:12.5px;margin-left:8px;">
        Trend ${item.trend_score} (${esc(item.trend_stage)}) · RS ${item.rs ?? "--"} · (${state.lightbox.index + 1}/${state.lightbox.items.length})
      </span>
      <a class="btn btn-sm" style="margin-left:8px;" href="${tvUrl(item.tv_symbol)}" target="_blank" rel="noopener">TradingView ↗</a>
    `;

    const body = document.getElementById("lightboxBody");
    body.innerHTML = `
      <div class="why-box" style="margin-bottom:10px;">${esc(item.why_today)}</div>
      <div class="kline-pair ${tfs.length === 1 ? "single" : ""}">
        ${tfs.map((tf) => `
          <div class="kline-box lightbox-chart-box ${creamCls}">
            <canvas data-lb-tf="${esc(tf)}"></canvas>
            <span class="kline-tf-badge">${esc(tf.toUpperCase())}</span>
          </div>
        `).join("")}
      </div>
    `;

    await Promise.all(tfs.map(tf => {
      const canvas = body.querySelector(`canvas[data-lb-tf="${tf}"]`);
      return canvas ? window.AlphaKline.mountCanvas(canvas, item, tf, state.prefs) : null;
    }));
  }

  // ================= Modals: Settings, Manual Paste, AI JSON Import =================
  function openModal(title, html) {
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = html;
    document.getElementById("modalBackdrop").classList.add("open");
  }

  function closeModal() {
    document.getElementById("modalBackdrop").classList.remove("open");
  }

  function openSettingsModal() {
    const p = state.prefs;
    openModal("Alpha Radar 圖表與介面設定（自動保存）", `
      <div class="form-grid">
        <div class="form-field">
          <label>K 線配色主題（完全沿用 RS Scanner）</label>
          <select id="setChartTheme">
            <option value="dark" ${p.chartTheme === "dark" ? "selected" : ""}>深色 (#292c35 藍/卡其)</option>
            <option value="cream" ${p.chartTheme === "cream" ? "selected" : ""}>米黃色 (#FAF0E1 空心黑/實心黑)</option>
          </select>
        </div>
        <div class="form-field">
          <label>均線類型</label>
          <select id="setMaType">
            <option value="SMA" ${p.maType === "SMA" ? "selected" : ""}>SMA（預設）</option>
            <option value="EMA" ${p.maType === "EMA" ? "selected" : ""}>EMA</option>
          </select>
        </div>
        <div class="form-field">
          <label>均線週期（三條，逗號分隔）</label>
          <input id="setMaPeriods" value="${esc((p.maPeriods || [30, 45, 60]).join(","))}">
        </div>
        <div class="form-field">
          <label>時區設定</label>
          <select id="setTz">
            <option value="Asia/Taipei" ${p.timezone === "Asia/Taipei" ? "selected" : ""}>台北時間 (TST / UTC+8)</option>
            <option value="America/New_York" ${p.timezone === "America/New_York" ? "selected" : ""}>美東時間 (ET)</option>
            <option value="UTC" ${p.timezone === "UTC" ? "selected" : ""}>UTC</option>
            <option value="EXCHANGE" ${p.timezone === "EXCHANGE" ? "selected" : ""}>依交易所當地時區</option>
          </select>
        </div>
        <div class="form-field">
          <label>突兀量第一級倍數（本根量 ÷ 前一根量）</label>
          <input id="setMult1" type="number" step="0.1" value="${p.mult1 ?? 2.5}">
        </div>
        <div class="form-field">
          <label>突兀量第二級倍數（本根量 ÷ 前一根量）</label>
          <input id="setMult2" type="number" step="0.1" value="${p.mult2 ?? 5.0}">
        </div>
        <div class="form-field">
          <label>圖表高度 (px)</label>
          <input id="setChartH" type="number" min="180" max="460" step="10" value="${p.chartHeight || 255}">
        </div>
        <div class="form-field">
          <label>機會圖牆</label>
          <div class="muted">一排一檔，最多兩張 K 線</div>
        </div>
        <div class="form-field">
          <label>雙週期排列方式</label>
          <select id="setLayout">
            <option value="side" ${p.chartLayout === "side" ? "selected" : ""}>左右並排（手機自動上下）</option>
            <option value="stacked" ${p.chartLayout === "stacked" ? "selected" : ""}>上下堆疊</option>
          </select>
        </div>
        <div class="form-field">
          <label>單圖 / 雙圖顯示</label>
          <select id="setView">
            <option value="dual" ${p.chartView === "dual" ? "selected" : ""}>雙週期（台美 1D+1H / 幣 4H+30M）</option>
            <option value="single" ${p.chartView === "single" ? "selected" : ""}>僅顯示大週期（1D / 4H）</option>
          </select>
        </div>
        <div class="form-field full">
          <label>台美股 1H 即時補抓 Proxy（沿用 RS Scanner Cloudflare Worker）</label>
          <input id="setProxy" value="${esc(p.stockProxyUrl || "")}">
        </div>
      </div>
      <div style="margin-top:16px;display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" id="resetPrefsBtn">恢復預設值</button>
        <button class="btn btn-primary" id="savePrefsBtn">儲存並立即套用</button>
      </div>
    `);

    document.getElementById("resetPrefsBtn").onclick = () => {
      state.prefs = { ...DEFAULT_PREFS };
      savePrefs();
      applyThemeAndCSSVars();
      closeModal();
      render();
      toast("已恢復預設設定");
    };

    document.getElementById("savePrefsBtn").onclick = () => {
      const maArr = document.getElementById("setMaPeriods").value
        .split(",")
        .map((x) => parseInt(x.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0)
        .slice(0, 3);
      state.prefs.chartTheme = document.getElementById("setChartTheme").value;
      state.prefs.maType = document.getElementById("setMaType").value;
      state.prefs.maPeriods = maArr.length ? maArr : [30, 45, 60];
      state.prefs.timezone = document.getElementById("setTz").value;
      state.prefs.mult1 = Math.max(1.2, parseFloat(document.getElementById("setMult1").value) || 2.5);
      state.prefs.mult2 = Math.max(state.prefs.mult1 + 0.5, parseFloat(document.getElementById("setMult2").value) || 5.0);
      state.prefs.chartHeight = Math.max(180, Math.min(460, parseInt(document.getElementById("setChartH").value, 10) || 320));
      state.prefs.cardsPerRow = 1;
      state.prefs.chartLayout = document.getElementById("setLayout").value;
      state.prefs.chartView = document.getElementById("setView").value;
      state.prefs.stockProxyUrl = document.getElementById("setProxy").value.trim() || window.AlphaKline.DEFAULT_STOCK_PROXY;
      savePrefs();
      applyThemeAndCSSVars();
      closeModal();
      render();
      toast("圖表與介面設定已保存");
    };
  }

  function openManualPasteModal() {
    openModal("手動匯入情報（文章／網址／Podcast／YouTube／筆記）", `
      <p class="muted" style="margin-top:0;font-size:12.5px;">
        輸入後會即時轉為標準 JSON Schema v1.0.0：可立即在本機瀏覽器預覽，並一鍵下載標準 JSON 放入 Drive <code>12_Manual_Input/</code> 或 Repo <code>inbox/incoming/</code> 由 Muse 定期合併。
      </p>
      <div class="form-grid">
        <div class="form-field">
          <label>來源平台</label>
          <select id="mpPlat">
            <option>Manual</option><option>X</option><option>Threads</option><option>Facebook</option>
            <option>Podcast</option><option>YouTube</option><option>Vocus</option><option>Substack</option>
          </select>
        </div>
        <div class="form-field"><label>作者 / 節目名稱</label><input id="mpAccount" placeholder="例如 股癌、摩股資本、個人觀察"></div>
        <div class="form-field">
          <label>市場</label>
          <select id="mpMarket"><option value="TW">TW 台股</option><option value="US">US 美股</option><option value="CRYPTO">CRYPTO</option><option value="CROSS_MARKET">跨市場</option></select>
        </div>
        <div class="form-field"><label>股票代號（選填，純產業可留空）</label><input id="mpSym" placeholder="例如 7765、NVDA、SOLUSDT.P"></div>
        <div class="form-field"><label>公司名稱（選填）</label><input id="mpCompany" placeholder="例如 中華資安"></div>
        <div class="form-field"><label>題材標籤（逗號分隔）</label><input id="mpThemes" placeholder="資安,AI電力"></div>
        <div class="form-field full"><label>原始連結 URL（選填）</label><input id="mpUrl" placeholder="https://..."></div>
        <div class="form-field full"><label>標題</label><input id="mpTitle" placeholder="簡明扼要的研究標題"></div>
        <div class="form-field full"><label>自行歸納的核心重點（請勿貼付費全文）</label><textarea id="mpSummary" rows="4" placeholder="請貼上重點摘要、催化劑或觀察筆記..."></textarea></div>
      </div>
      <div style="margin-top:14px;display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" id="mpDownloadBtn">⬇ 下載標準 JSON 給 Muse</button>
        <button class="btn btn-primary" id="mpSaveBtn">＋ 立即加入情報來源</button>
      </div>
    `);

    const buildRecord = () => {
      const plat = document.getElementById("mpPlat").value;
      const mkt = document.getElementById("mpMarket").value;
      const sym = document.getElementById("mpSym").value.trim().toUpperCase();
      const title = document.getElementById("mpTitle").value.trim();
      const summary = document.getElementById("mpSummary").value.trim();
      if (!title || !summary) { toast("請填寫標題與重點摘要"); return null; }
      const now = new Date().toISOString();
      const exch = mkt === "TW" && sym ? "TWSE" : mkt === "US" && sym ? "NASDAQ" : mkt === "CRYPTO" && sym ? "BINANCE" : "N/A";
      const access = (plat === "Vocus" || plat === "Substack") ? "summary_only" : "public";
      return {
        schema_version: "1.0.0",
        intelligence_id: `intel_${now.slice(0, 10).replace(/-/g, "")}_manual_${Math.random().toString(36).slice(2, 8)}`,
        source_platform: plat,
        source_account: document.getElementById("mpAccount").value.trim() || "個人筆記",
        source_type: plat === "Podcast" ? "podcast_episode" : plat === "YouTube" ? "youtube_video" : access === "summary_only" ? "subscription_summary" : "manual_note",
        source_url: document.getElementById("mpUrl").value.trim(),
        published_at: now,
        collected_at: now,
        first_seen_at: now,
        reporter_ai: "Manual",
        market: mkt,
        exchange: exch,
        symbol: sym,
        tradingview_symbol: sym && exch !== "N/A" ? `${exch}:${sym}` : "",
        company_name: document.getElementById("mpCompany").value.trim(),
        sector: [],
        sub_industry: [],
        themes: document.getElementById("mpThemes").value.split(",").map((x) => x.trim()).filter(Boolean),
        title,
        summary: summary.slice(0, 950),
        key_claims: [summary.slice(0, 220)],
        catalysts: [],
        bullish_thesis: [],
        bearish_thesis: [],
        risks: [],
        evidence: [{ fact_type: "author_opinion", statement: summary.slice(0, 240), metric_value: null, as_of: now.slice(0, 10), source_ref: "Manual Import" }],
        ai_extension: null,
        follow_up_items: [],
        confidence: 0.75,
        verification_status: "unverified",
        related_symbols: [],
        related_sources: [],
        media_meta: null,
        access_level: access,
        is_demo: false,
      };
    };

    document.getElementById("mpSaveBtn").onclick = () => {
      const rec = buildRecord();
      if (!rec) return;
      state.localIntel.unshift(rec);
      localStorage.setItem(LS_LOCAL_INTEL_KEY, JSON.stringify(state.localIntel));
      state.data.sources.unshift(rec);
      closeModal();
      render();
      toast("已加入本機情報來源，亦可下載 JSON 同步至 Repo");
    };

    document.getElementById("mpDownloadBtn").onclick = () => {
      const rec = buildRecord();
      if (!rec) return;
      const blob = new Blob([JSON.stringify(rec, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${rec.intelligence_id}.json`;
      a.click();
      toast(`已下載 ${rec.intelligence_id}.json`);
    };
  }

  function openAiJsonImportModal() {
    openModal("匯入外部 GPT / Gemini 獨立研究 JSON（零額外 API 費用）", `
      <p class="muted" style="margin-top:0;font-size:12.5px;">
        請貼上依 <code>schema/ai_research.schema.json</code> 產出的 GPT 或 Gemini 研究 JSON，系統將即時驗證並更新本頁對照與交叉判讀。
      </p>
      <div class="form-field full">
        <textarea id="aiJsonInput" rows="12" class="mono" placeholder='{"schema_version":"1.0.0","report_id":"res_...","analyst_ai":"GPT", ...}'></textarea>
      </div>
      <div style="margin-top:12px;display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn btn-primary" id="applyAiJsonBtn">驗證並載入研究報告</button>
      </div>
    `);
    document.getElementById("applyAiJsonBtn").onclick = () => {
      try {
        const obj = JSON.parse(document.getElementById("aiJsonInput").value);
        if (obj.schema_version !== "1.0.0" || !["GPT", "Gemini"].includes(obj.analyst_ai)) {
          throw new Error("schema_version 須為 1.0.0 且 analyst_ai 須為 GPT 或 Gemini");
        }
        if (obj.access_level === "private_only") {
          throw new Error("private_only 報告禁止載入公開介面");
        }
        if (obj.analyst_ai === "GPT") state.data.research.gpt_latest = obj;
        else state.data.research.gemini_latest = obj;
        closeModal();
        render();
        toast(`已載入 ${obj.analyst_ai} 研究報告 (${obj.market_data_date})`);
      } catch (e) {
        toast(`JSON 驗證失敗：${e.message}`);
      }
    };
  }

  // ================= Main Render & Event Wiring =================
  function switchTab(nextTab) {
    state.scrollByTab[state.tab] = window.scrollY;
    state.tab = nextTab;
    document.querySelectorAll(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === nextTab));
    render();
    window.scrollTo({ top: state.scrollByTab[nextTab] || 0, behavior: "instant" });
  }

  function render() {
    const root = document.getElementById("appRoot");
    if (state.tab === "brief") root.innerHTML = renderBrief();
    else if (state.tab === "wall") root.innerHTML = renderWall();
    else if (state.tab === "narratives") root.innerHTML = renderNarratives();
    else if (state.tab === "research") root.innerHTML = renderResearch();
    else if (state.tab === "sources") root.innerHTML = renderSources();
    else if (state.tab === "history") root.innerHTML = renderHistory();

    bindDynamicEvents();
    setupKlineObserver();
  }

  function bindDynamicEvents() {
    const root = document.getElementById("appRoot");

    root.querySelectorAll("[data-goto-tab]").forEach((el) => {
      el.onclick = () => switchTab(el.dataset.gotoTab);
    });

    root.querySelectorAll("[data-open-theme]").forEach((el) => {
      el.onclick = () => {
        state.filters.theme = el.dataset.openTheme;
        switchTab("wall");
      };
    });

    root.querySelectorAll("[data-toggle-fav]").forEach((el) => {
      el.onclick = () => {
        const id = el.dataset.toggleFav;
        if (state.favs.has(id)) state.favs.delete(id);
        else state.favs.add(id);
        saveFavs();
        render();
      };
    });

    root.querySelectorAll("[data-toggle-study]").forEach((el) => {
      el.onclick = () => {
        const id = el.dataset.toggleStudy;
        if (state.studyList.has(id)) { state.studyList.delete(id); toast("已移出研究清單"); }
        else { state.studyList.add(id); toast("已加入研究清單"); }
        saveStudyList();
        render();
      };
    });

    root.querySelectorAll("[data-expand-src]").forEach((el) => {
      el.onclick = () => {
        const id = el.dataset.expandSrc;
        if (state.expandedSources.has(id)) state.expandedSources.delete(id);
        else state.expandedSources.add(id);
        render();
      };
    });

    root.querySelectorAll("[data-copy-tv]").forEach((el) => {
      el.onclick = () => {
        navigator.clipboard?.writeText(el.dataset.copyTv || "");
        toast(`已複製 ${el.dataset.copyTv}`);
      };
    });

    root.querySelectorAll("[data-view-sym-intel]").forEach((el) => {
      el.onclick = () => {
        state.filters.srcSymbol = el.dataset.viewSymIntel;
        switchTab("sources");
      };
    });

    root.querySelectorAll("[data-open-lb]").forEach((el) => {
      if (el.classList.contains("kline-box")) {
        el.ondblclick = () => openLightbox(el.dataset.openLb, "dual");
      } else {
        el.onclick = () => openLightbox(el.dataset.openLb, "dual");
      }
    });

    // Brief buttons
    const copyBrief = document.getElementById("copyBriefBtn");
    if (copyBrief) {
      copyBrief.onclick = () => {
        const b = state.data.brief;
        const txt = [
          `# Alpha Radar 每日市場五分鐘 (${b.brief_date})`,
          `## ${b.headline}`,
          b.summary_paragraph,
          "",
          "### 關鍵數字",
          ...(b.key_numbers || []).map((k) => `- ${k.label}: ${k.value} (${k.delta}) — ${k.context}`),
          "",
          "### 優先觀察標的",
          ...(b.priority_watch || []).map((p) => `- ${p.tv_symbol} ${p.company_name} | Trend ${p.trend_score} (${p.trend_stage}) | RS ${p.rs ?? "--"} — ${p.why_today}`),
          "",
          "### 接下來觀察",
          ...(b.next_observations || []).map((x, i) => `${i + 1}. ${x}`),
        ].join("\n");
        navigator.clipboard?.writeText(txt);
        toast("已複製今日市場五分鐘全文！");
      };
    }

    const copyTvBrief = document.getElementById("copyTvBriefBtn");
    if (copyTvBrief) {
      copyTvBrief.onclick = () => {
        const syms = (state.data.brief.priority_watch || []).map((p) => p.tv_symbol).filter(Boolean).join(",");
        navigator.clipboard?.writeText(syms);
        toast(`已複製 TradingView 清單 (${syms})`);
      };
    }

    // Wall filter handlers
    root.querySelectorAll("[data-stage-count]").forEach(b => b.onclick=()=>{state.filters.stage = state.filters.stage===b.dataset.stageCount?"ALL":b.dataset.stageCount;render();});
    root.querySelectorAll("[data-wall-mkt]").forEach((b) => {
      b.onclick = () => { state.filters.market = b.dataset.wallMkt; render(); };
    });
    const bindSel = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.onchange = () => { state.filters[key] = el.value; render(); };
    };
    bindSel("wallPathSel", "path");
    bindSel("wallStageSel", "stage");
    bindSel("wallThemeSel", "theme");
    bindSel("wallSortSel", "sort");
    bindSel("srcMktSel", "srcMarket");
    bindSel("srcPlatSel", "srcPlatform");
    bindSel("srcAiSel", "srcAI");
    bindSel("srcVerifSel", "srcVerif");

    const clearTheme = document.getElementById("clearThemeFilterBtn");
    if (clearTheme) clearTheme.onclick = () => { state.filters.theme = "ALL"; render(); };

    const clearSrcSym = document.getElementById("clearSrcSymBtn");
    if (clearSrcSym) clearSrcSym.onclick = () => { state.filters.srcSymbol = ""; render(); };

    const toggleMode = document.getElementById("toggleWallModeBtn");
    if (toggleMode) {
      toggleMode.onclick = () => {
        state.prefs.wallMode = state.prefs.wallMode === "quick" ? "research" : "quick";
        savePrefs();
        render();
      };
    }

    const quickChartTheme = document.getElementById("quickChartThemeBtn");
    if (quickChartTheme) {
      quickChartTheme.onclick = () => {
        toggleChartTheme();
      };
    }

    const quickLayout = document.getElementById("quickChartLayoutBtn");
    if (quickLayout) {
      quickLayout.onclick = () => {
        state.prefs.chartLayout = state.prefs.chartLayout === "stacked" ? "side" : "stacked";
        savePrefs();
        render();
      };
    }

    const expTv = document.getElementById("exportVisibleTvBtn");
    if (expTv) {
      expTv.onclick = () => {
        const syms = getFilteredOpportunities().map((o) => o.tv_symbol).filter(Boolean).join(",");
        navigator.clipboard?.writeText(syms);
        toast(`已複製 ${getFilteredOpportunities().length} 檔 TradingView 清單`);
      };
    }

    const mpBtn = document.getElementById("manualPasteBtn");
    if (mpBtn) mpBtn.onclick = openManualPasteModal;

    const aiBtn = document.getElementById("importAiJsonBtn");
    if (aiBtn) aiBtn.onclick = openAiJsonImportModal;
  }

  function toggleChartTheme() {
    state.prefs.chartTheme = state.prefs.chartTheme === "cream" ? "dark" : "cream";
    savePrefs();
    applyThemeAndCSSVars();
    render();
    if (document.getElementById("lightboxBackdrop").classList.contains("open")) renderLightbox();
  }

  function bindGlobalEvents() {
    document.getElementById("brandHomeBtn").onclick = () => switchTab("brief");
    document.querySelectorAll(".nav-tab").forEach((b) => {
      b.onclick = () => switchTab(b.dataset.tab);
    });

    const searchInput = document.getElementById("globalSearch");
    searchInput.addEventListener("input", () => {
      state.filters.search = searchInput.value;
      render();
    });

    document.getElementById("datePrev").onclick = () => stepBriefDate(-1);
    document.getElementById("dateNext").onclick = () => stepBriefDate(1);
    document.getElementById("dateSelect").addEventListener("change", (e) => {
      switchBriefDate(e.target.value);
    });

    document.getElementById("favFilterBtn").onclick = () => {
      state.filters.onlyFavs = !state.filters.onlyFavs;
      document.getElementById("favFilterBtn").classList.toggle("active", state.filters.onlyFavs);
      if (state.filters.onlyFavs && state.tab !== "wall") switchTab("wall");
      else render();
    };

    document.getElementById("settingsBtn").onclick = openSettingsModal;
    document.getElementById("themeToggleBtn").onclick = () => {
      toggleChartTheme();
    };

    document.getElementById("modalCloseBtn").onclick = closeModal;
    document.getElementById("modalBackdrop").onclick = (e) => { if (e.target.id === "modalBackdrop") closeModal(); };

    document.getElementById("lbCloseBtn").onclick = closeLightbox;
    document.getElementById("lightboxBackdrop").onclick = (e) => { if (e.target.id === "lightboxBackdrop") closeLightbox(); };
    document.getElementById("lbPrevBtn").onclick = () => {
      if (state.lightbox.index > 0) { state.lightbox.index--; renderLightbox(); }
    };
    document.getElementById("lbNextBtn").onclick = () => {
      if (state.lightbox.index < state.lightbox.items.length - 1) { state.lightbox.index++; renderLightbox(); }
    };
    document.getElementById("lbModeToggle").onclick = () => {
      state.lightbox.mode = state.lightbox.mode === "dual" ? "large" : state.lightbox.mode === "large" ? "small" : "dual";
      renderLightbox();
    };

    document.addEventListener("keydown", (e) => {
      if (state.lightbox.index >= 0) {
        if (e.key === "Escape") closeLightbox();
        else if (e.key === "ArrowLeft" && state.lightbox.index > 0) { state.lightbox.index--; renderLightbox(); }
        else if (e.key === "ArrowRight" && state.lightbox.index < state.lightbox.items.length - 1) { state.lightbox.index++; renderLightbox(); }
        return;
      }
      if (e.key === "/" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
        e.preventDefault();
        searchInput.focus();
      }
      if (e.key === "Escape") closeModal();
    });

    window.addEventListener("resize", () => {
      clearTimeout(window._arResizeT);
      window._arResizeT = setTimeout(() => window.AlphaKline.redrawAllVisible(state.prefs), 160);
    });
  }

  async function init() {
    applyThemeAndCSSVars();
    saveFavs();
    bindGlobalEvents();
    try {
      await fetchAllData();
      render();
    } catch (err) {
      document.getElementById("appRoot").innerHTML = `
        <div class="soft-card">
          <h3>資料載入失敗</h3>
          <p class="muted">${esc(err.message)}。請先執行 <code>python3 scripts/update_alpha_radar.py</code> 產生 <code>site/data/*.json</code>。</p>
        </div>
      `;
    }
  }

  init();
})();
