/**
 * Alpha Radar V2 — Private Financial Research Evening Brief + 100% V1.2 Opportunity Wall Parity
 * - Uses V1.2 dark research workspace typography, topbar, controls, Lightbox, and full-width Opportunity Wall
 * - Preserves all V2 Evening Brief 7-section layout, collapsed lazy-loaded K-lines, diagrams, X veracity separation,
 *   rotation alerts, consensus/divergence, and cross-date persistent research tracker
 * - Powered by hardened AlphaKlineV2 (request dedup, retry, source status, per-chart error isolation)
 */
(function () {
  "use strict";

  const DATA_BASE = "../data";
  const LS_PREFS = "alpha_radar_v2_prefs";
  const LS_FAVS = "alpha_radar_favs_v1";
  const LS_STUDY = "alpha_radar_study_v1";

  const DEFAULT_PREFS = {
    chartTheme: "dark",
    maType: "SMA",
    maPeriods: [30, 45, 60],
    timezone: "Asia/Taipei",
    mult1: 2.5,
    mult2: 5.0,
    chartHeight: 320,
    chartLayout: "side",
    chartView: "dual",
    wallMode: "research",
    stockProxyUrl: window.AlphaKlineV2?.DEFAULT_STOCK_PROXY || "https://rs-stock-proxy.wyverner2005.workers.dev",
  };

  function loadJsonLS(k, fb) {
    try { const r = localStorage.getItem(k); return r ? JSON.parse(r) : fb; } catch (_) { return fb; }
  }

  const state = {
    tab: "brief",
    scrollByTab: {},
    prefs: { ...DEFAULT_PREFS, ...loadJsonLS(LS_PREFS, {}) },
    favs: new Set(loadJsonLS(LS_FAVS, ["TW:7765"])),
    studyList: new Set(loadJsonLS(LS_STUDY, ["TW:7765"])),
    expandedStories: new Set(),
    expandedCharts: new Set(),       // ALL Evening Brief charts collapsed by default!
    expandedSources: new Set(),
    mobileChartTF: {},               // chartId -> 'large' | 'small' | 'both'
    showYesterdayDiff: false,
    showUnchangedTracker: false,
    datePreset: "today",
    filters: {
      search: "",
      onlyFavs: false,
      market: "ALL",
      path: "ALL",
      stage: "ALL",
      theme: "ALL",
      sort: "priority",
      srcPlatform: "ALL",
      srcClaim: "ALL",
      srcSymbol: "",
    },
    lightbox: { items: [], index: -1, mode: "dual", savedScrollY: 0 },
    observer: null,
    data: {
      manifest: null,
      briefV2: null,
      opportunities: [],
      trendConfig: null,
      narratives: [],
      research: null,
      sources: [],
      history: null,
    },
  };

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const isNumeric = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
  const valueText = (v, suffix = "") => (isNumeric(v) ? esc(v) + suffix : "—");
  const signedText = (v, suffix = "") => (isNumeric(v) ? (Number(v) > 0 ? "+" : "") + esc(v) + suffix : "—");
  const fmtPct = (v) => (v == null || Number.isNaN(Number(v)) ? "--" : `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)}%`);
  const pctClass = (v) => (v == null ? "muted" : Number(v) > 0 ? "pos" : Number(v) < 0 ? "neg" : "muted");
  const tvUrl = (tvSym) => `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym || "")}`;
  const pairTFs = (item) => (item.market === "CRYPTO" ? ["4h", "30m"] : ["1d", "1h"]);

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function savePrefs() { localStorage.setItem(LS_PREFS, JSON.stringify(state.prefs)); }
  function saveFavs() {
    localStorage.setItem(LS_FAVS, JSON.stringify([...state.favs]));
    const fc = document.getElementById("favCount");
    if (fc) fc.textContent = String(state.favs.size);
  }
  function saveStudyList() { localStorage.setItem(LS_STUDY, JSON.stringify([...state.studyList])); }

  function applyCSSVars() {
    document.documentElement.style.setProperty("--chart-h", `${state.prefs.chartHeight || 320}px`);
    const kBtn = document.getElementById("klineThemeBtn");
    if (kBtn) {
      kBtn.textContent = state.prefs.chartTheme === "cream" ? "K線：米黃" : "K線：深色";
      kBtn.setAttribute("aria-pressed", String(state.prefs.chartTheme === "cream"));
    }
  }

  function meter(v, cls) {
    if (!isNumeric(v)) return '<span class="ar-meter unavailable" aria-label="無資料"></span>';
    return `<span class="ar-meter ${cls}" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, Number(v)))}%"></i></span>`;
  }

  // ================= Data Loading & Date Switching =================
  async function fetchData() {
    const [manifest, briefV2, opps, narratives, research, sources, history] = await Promise.all([
      fetch(`${DATA_BASE}/manifest.json`).then((r) => r.json()),
      fetch(`${DATA_BASE}/brief_v2_latest.json`).then((r) => r.json()),
      fetch(`${DATA_BASE}/opportunities.json`).then((r) => r.json()),
      fetch(`${DATA_BASE}/narratives.json`).then((r) => r.json()),
      fetch(`${DATA_BASE}/research.json`).then((r) => r.json()),
      fetch(`${DATA_BASE}/sources.json`).then((r) => r.json()),
      fetch(`${DATA_BASE}/history.json`).then((r) => r.json()),
    ]);
    state.data.manifest = manifest;
    state.data.briefV2 = briefV2;
    state.data.opportunities = opps.items || [];
    state.data.trendConfig = opps.trend_config || null;
    state.data.narratives = narratives.items || [];
    state.data.research = research;
    state.data.sources = sources.items || [];
    state.data.history = history;

    const fm = document.getElementById("footerMeta");
    if (fm && manifest) {
      const upd = briefV2.source_freshness?.updated_at_tst || manifest.generated_at_tst || "--";
      fm.textContent = `晚報更新 ${upd} · 台股行情 ${manifest.market_radar_dates?.tw || "--"} ｜ 美股行情 ${manifest.market_radar_dates?.us || "--"} · 僅供個人研究參考`;
    }
  }

  async function loadBriefByDate(dateStr, preset = "calendar") {
    try {
      const latest = state.data.manifest?.latest_brief_v2_date || state.data.briefV2?.brief_date;
      const url = dateStr === latest
        ? `${DATA_BASE}/brief_v2_latest.json`
        : `${DATA_BASE}/briefs_v2/${encodeURIComponent(dateStr)}.json`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`尚無 ${dateStr} 的 V2 歷史晚報快照`);
      state.data.briefV2 = await r.json();
      state.datePreset = preset;
      state.expandedCharts.clear();
      state.expandedStories.clear();
      render();
      toast(`已切換至 ${dateStr} 歷史晚報（保留當日原始判斷）`);
    } catch (e) {
      toast(e.message || "找不到該日期快照");
    }
  }

  // ================= Diagrams (03｜今晚值得精讀) =================
  function renderDiagram(diag) {
    if (!diag) return "";
    if (diag.type === "flow_chain" && Array.isArray(diag.steps)) {
      return `
        <div class="diagram-box">
          <div class="diagram-title">${esc(diag.title)}</div>
          <div class="flow-chain">
            ${diag.steps.map((st, idx) => `
              ${idx > 0 ? `<div class="flow-arrow" aria-hidden="true">→</div>` : ""}
              <div class="flow-step ${esc(st.status || "")}">
                <div class="flow-step-lbl">${esc(st.label)}</div>
                <div class="flow-step-sub">${esc(st.sub)}</div>
              </div>
            `).join("")}
          </div>
        </div>
      `;
    }
    if (diag.type === "comparison_matrix" && Array.isArray(diag.columns)) {
      return `
        <div class="diagram-box">
          <div class="diagram-title">${esc(diag.title)}</div>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr>${diag.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
              <tbody>
                ${(diag.rows || []).map((row) => `
                  <tr>${row.map((cell, i) => `<td class="${i === 0 ? "mono" : ""}">${esc(cell)}</td>`).join("")}</tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
    return "";
  }

  // ================= 01｜V2 Evening Brief 市場五分鐘 (V1.2 Typography & Layout) =================
  function renderBriefV2() {
    const b = state.data.briefV2;
    if (!b) return `<div class="loading-box">尚無 V2 晚報資料</div>`;

    const eh = b.editorial_headline || {};
    const sf = b.source_freshness || {};
    const rt = b.research_tracker || {};
    const diff = b.changes_since_yesterday || {};
    const v2Dates = state.data.manifest?.available_brief_v2_dates || [b.brief_date];
    const markets = sf.markets || sf.market_dates || [];
    const delayed = markets.some((m) => m.delayed || m.is_delayed);

    return `
      <div class="editorial-container">
        <!-- Date Switcher & Separated Brief vs Market Dates -->
        <div class="v2-date-bar">
          <div class="v2-date-presets">
            <button class="btn btn-sm ${state.datePreset === "today" ? "active" : ""}" data-date-preset="today">今日</button>
            <button class="btn btn-sm ${state.datePreset === "yesterday" ? "active" : ""}" data-date-preset="yesterday">昨日</button>
            <button class="btn btn-sm ${state.datePreset === "week" ? "active" : ""}" data-date-preset="week">近 7 日 (${Math.min(7, v2Dates.length)})</button>
            <select class="select-ctrl mono" id="v2DateSelect" aria-label="歷史日曆">
              ${v2Dates.map((d) => `<option value="${esc(d)}" ${d === b.brief_date ? "selected" : ""}>📅 ${esc(d)}</option>`).join("")}
            </select>
          </div>
          <div class="v2-freshness-strip mono">
            <span>${esc(sf.edition_display || (b.brief_date.slice(5).replace("-", "/") + " 市場晚報"))} · ${esc(sf.updated_at_tst || state.data.manifest?.generated_at_tst || "")}</span>
            <span class="fresh-pill ${delayed ? "delayed" : ""}">
              ${markets.map((m) => `${esc(m.label)} ${esc(m.as_of_date || m.trade_date || "--")}${(m.delayed || m.is_delayed) ? " (延遲)" : ""}`).join(" ｜ ")}
            </span>
          </div>
        </div>

        <!-- 01｜今晚一句話 (V1.2 Hero Visual DNA) -->
        <section class="brief-hero">
          <div class="hero-eyebrow">
            <span class="eyebrow-tag">01｜今晚一句話 · ${esc(eh.edition_label || "私人研究晚報")}</span>
            <span class="mono">閱讀時間約 5 分鐘</span>
          </div>
          <h1 class="hero-headline">${esc(eh.title)}</h1>
          <p class="hero-summary">${esc(eh.core_conclusion)}</p>

          <div class="hero-kpis">
            ${(eh.key_numbers || []).slice(0, 3).map((k) => `
              <div>
                <div class="hero-kpi-label">${esc(k.label)} <span class="mono muted" style="font-size:12px;">(${esc(k.as_of)})</span></div>
                <div class="hero-kpi-val">${esc(k.value)}</div>
                <div class="hero-kpi-sub ${k.tone === "positive" ? "pos" : k.tone === "negative" ? "neg" : "muted"}">${esc(k.delta)}</div>
              </div>
            `).join("")}
          </div>

          <div class="hero-bottom">
            <div class="narrative-tags">
              ${(eh.narrative_tags || []).map((t) => `<span class="tag-pill" data-open-theme="${esc(t.replace(/第二梯隊|許可|修復/g, ""))}"># ${esc(t)}</span>`).join("")}
            </div>
            <div class="filter-group">
              <button class="btn btn-sm" id="toggleDiffBtn">${state.showYesterdayDiff ? "收合昨日差異 ▲" : "昨日與今日差異 ▾"}</button>
              <button class="btn btn-sm btn-gold" id="copyV2BriefBtn">複製晚報全文</button>
            </div>
          </div>
        </section>

        ${state.showYesterdayDiff ? `
          <div class="diff-banner">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong style="color:var(--gold);">昨日與今日實質差異摘要</strong>
              <span class="mono muted" style="font-size:12px;">對照基準：${esc(diff.compared_to_date || "昨日")}</span>
            </div>
            <ul class="diff-list">
              ${(diff.highlights || []).map((h) => `<li>${esc(h)}</li>`).join("")}
            </ul>
          </div>
        ` : ""}

        <!-- 02｜今日市場故事 -->
        ${(b.market_stories || []).length ? `
          <section class="section-block">
            <div class="section-header">
              <h2 class="section-title"><span class="section-kicker">02</span>今日市場故事</h2>
              <span class="section-sub">跨來源去重整合 · 預設精簡摘要，點擊展開深度剖析</span>
            </div>
            <div class="story-list">
              ${b.market_stories.map((st) => {
                const open = state.expandedStories.has(st.story_id);
                return `
                  <article class="story-card">
                    <div class="story-meta-row">
                      <span class="fact-badge infer">${esc(st.tag)}</span>
                      <span class="stage-badge" style="font-size:12px;">${esc(st.consensus_tag)}</span>
                      <span class="muted" style="font-size:12.5px;">${(st.sources || []).length} 個獨立來源</span>
                    </div>
                    <h3 class="story-headline">${esc(st.headline)}</h3>
                    <p class="story-summary">${esc(st.one_line_summary)}</p>
                    <div class="story-footer-row">
                      <div class="filter-group">
                        ${(st.related_symbols || []).map((sym) => `<button class="sym-pill" data-jump-sym="${esc(sym)}">${esc(sym)}</button>`).join("")}
                      </div>
                      <button class="btn btn-sm" data-toggle-story="${esc(st.story_id)}">
                        ${open ? "收合完整分析 ▲" : "展開完整故事 ▾"}
                      </button>
                    </div>

                    ${open ? `
                      <div class="story-details">
                        <div class="story-detail-block"><div class="story-detail-label">發生了什麼</div>${esc(st.what_happened)}</div>
                        <div class="story-detail-block"><div class="story-detail-label">為什麼重要</div>${esc(st.why_it_matters)}</div>
                        <div class="story-detail-block"><div class="story-detail-label">可能影響的產業與公司</div>${esc((st.affected_sectors_companies || []).join(" ｜ "))}</div>
                        <div class="story-detail-block"><div class="story-detail-label">市場目前如何反應</div>${esc(st.market_reaction)}</div>
                        <div class="story-detail-block"><div class="story-detail-label">AI 獨立解讀</div>${esc(st.ai_interpretation)}</div>
                        <div class="story-detail-block counter"><div class="story-detail-label">反方觀點與不確定性</div>${esc(st.counter_view_uncertainty)}</div>
                        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:13px;">
                          <span class="muted">原始來源：</span>
                          ${(st.sources || []).map((src) => src.url
                            ? `<a class="btn btn-sm" href="${esc(src.url)}" target="_blank" rel="noopener">${esc(src.account)} · ${esc(src.label)} ↗</a>`
                            : `<span class="tag-pill">${esc(src.account)} · ${esc(src.label)}</span>`
                          ).join("")}
                        </div>
                      </div>
                    ` : ""}
                  </article>
                `;
              }).join("")}
            </div>
          </section>
        ` : ""}

        <!-- 03｜今晚值得精讀 -->
        ${(b.featured_insights || []).length ? `
          <section class="section-block">
            <div class="section-header">
              <h2 class="section-title"><span class="section-kicker">03</span>今晚值得精讀</h2>
              <span class="section-sub">概念圖解與延伸思考 · 訂閱內容僅收錄合規精簡摘要與原連結</span>
            </div>
            <div class="story-list">
              ${b.featured_insights.map((ins) => `
                <article class="insight-card">
                  <div class="story-meta-row">
                    <span class="fact-badge infer">${esc(ins.source_label)}</span>
                    ${ins.access_level === "summary_only" ? `<span class="tag-pill">合規重點摘要</span>` : ""}
                  </div>
                  <h3 class="story-headline" style="font-size:21px;">${esc(ins.topic)}</h3>
                  <p class="story-summary" style="margin-bottom:0;">${esc(ins.author_core_point)}</p>
                  ${renderDiagram(ins.diagram)}
                  <div class="story-details" style="margin-top:12px;padding-top:12px;">
                    <div class="story-detail-block"><div class="story-detail-label">對產業的影響</div>${esc(ins.industry_impact)}</div>
                    <div class="story-detail-block"><div class="story-detail-label">GPT × Gemini 延伸思考</div>${esc(ins.ai_extension)}</div>
                  </div>
                  <div class="story-footer-row" style="margin-top:14px;">
                    <div class="filter-group">
                      <span class="muted" style="font-size:13px;">延伸研究標的：</span>
                      ${(ins.study_symbols || []).map((s) => `<button class="sym-pill" data-jump-sym="${esc(s)}">${esc(s)}</button>`).join("")}
                    </div>
                    ${ins.source_url ? `<a class="btn btn-sm" href="${esc(ins.source_url)}" target="_blank" rel="noopener">前往原文出處 ↗</a>` : ""}
                  </div>
                </article>
              `).join("")}
            </div>
          </section>
        ` : ""}

        <!-- 04｜X 上正在討論什麼 -->
        ${(b.social_highlights || []).length ? `
          <section class="section-block">
            <div class="section-header">
              <h2 class="section-title"><span class="section-kicker">04</span>X 上正在討論什麼</h2>
              <span class="section-sub">Grok 每日精選 · 消息查證狀態與資料格式完整度分開標示</span>
            </div>
            <div class="social-grid">
              ${b.social_highlights.map((sh) => `
                <article class="social-card">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <span class="mono" style="font-size:13.5px;font-weight:700;color:var(--accent);">${esc(sh.author)}</span>
                    <span class="claim-badge ${esc(sh.claim_status)}" title="資料格式完整度：${esc(sh.schema_completeness)}（不因缺少選填欄位誤判消息真偽）">
                      ${esc(sh.claim_status_label)}
                    </span>
                  </div>
                  <h3 style="margin:0;font-size:17.5px;line-height:1.45;">${esc(sh.zh_title)}</h3>
                  <p style="margin:0;font-size:15px;color:var(--text-secondary);">${esc(sh.zh_summary)}</p>
                  <div style="font-size:14px;padding:10px 12px;border-radius:8px;background:var(--surface-tint);border-left:3px solid var(--accent);color:var(--text-secondary);">
                    <strong style="color:var(--accent);">為什麼值得關注：</strong>${esc(sh.why_worth_watching)}
                  </div>
                  <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:10px;border-top:1px solid var(--border);font-size:12.5px;">
                    <div class="filter-group">
                      ${(sh.related_symbols || []).map((s) => `<span class="sym-pill">${esc(s)}</span>`).join("")}
                      ${(sh.related_themes || []).slice(0, 2).map((t) => `<span class="tag-pill">${esc(t)}</span>`).join("")}
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;">
                      <span class="mono muted">${esc(String(sh.published_at || "").slice(5, 16).replace("T", " "))}</span>
                      ${sh.source_url ? `<a href="${esc(sh.source_url)}" target="_blank" rel="noopener">原貼文 ↗</a>` : ""}
                    </div>
                  </div>
                </article>
              `).join("")}
            </div>
          </section>
        ` : ""}

        <!-- 05｜AI 資金輪動提醒 + 多來源共識與分歧 -->
        ${(b.rotation_alerts || []).length ? `
          <section class="section-block">
            <div class="section-header">
              <h2 class="section-title"><span class="section-kicker">05</span>AI 資金輪動提醒</h2>
              <a class="btn btn-sm" href="https://wyverner2005.github.io/market-radar/" target="_blank" rel="noopener">完整板塊排名與數據 → Market Radar ↗</a>
            </div>
            <div class="rotation-list">
              ${b.rotation_alerts.map((r) => `
                <article class="rotation-card">
                  <div class="rot-top">
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                      <strong style="font-size:17px;">${esc(r.sector)}</strong>
                      <span class="rot-state ${esc(r.state_key)}">${esc(r.state_label)}</span>
                    </div>
                    <div class="rs-gauge-row">
                      <span class="mono" style="font-size:13px;font-weight:700;">RS ${r.rs ?? "--"}</span>
                      <div class="rs-gauge-track"><div class="rs-gauge-fill" style="width:${Math.max(4, Math.min(100, Number(r.rs || 0)))}%"></div></div>
                      <span class="mono ${(r.rs_delta_5d || 0) >= 0 ? "pos" : "neg"}" style="font-size:13px;font-weight:700;">5d ${r.rs_delta_5d != null ? (r.rs_delta_5d >= 0 ? "+" : "") + r.rs_delta_5d : "--"}</span>
                    </div>
                  </div>
                  <div class="mono muted" style="font-size:12.5px;margin-bottom:8px;">${esc(r.metric_note)}</div>
                  <div style="font-size:15px;color:var(--text-secondary);">${esc(r.reason)}</div>
                  <div style="font-size:14px;color:var(--muted);margin-top:6px;">
                    <strong>敘事支持：</strong>${r.has_narrative_support ? "有" : "無"}（${esc(r.narrative_note)}） · <strong>內部擴散：</strong>${esc(r.internal_breadth)}
                  </div>
                  ${(r.leaders?.length || r.tier2_watch?.length) ? `
                    <div style="font-size:14px;margin-top:6px;color:var(--text-secondary);">
                      ${r.leaders?.length ? `<strong>代表股：</strong>${esc(r.leaders.join("、"))}` : ""}
                      ${r.tier2_watch?.length ? ` ｜ <strong style="color:var(--gold);">第二梯隊觀察：</strong>${esc(r.tier2_watch.join("、"))}` : ""}
                    </div>
                  ` : ""}
                  <div class="rot-takeaway">${esc(r.key_takeaway)}</div>
                </article>
              `).join("")}
            </div>

            ${(b.consensus_divergence || []).length ? `
              <div style="margin-top:22px;">
                <h3 style="font-size:18px;margin:0 0 12px;color:var(--gold);">多來源共識與分歧（僅呈現實際取得之來源，絕不虛構缺席 AI 觀點）</h3>
                <div class="consensus-grid">
                  ${b.consensus_divergence.map((cd) => `
                    <details class="rotation-card" style="cursor:pointer;">
                      <summary style="list-style:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">
                        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                          <strong style="font-size:16px;">${esc(cd.topic)}</strong>
                          <span class="fact-badge ${cd.classification === "多來源共識" ? "fact" : cd.classification.includes("背離") ? "demo" : "infer"}">${esc(cd.classification)}</span>
                        </div>
                        <span class="muted" style="font-size:13px;">展開各來源觀點 ▾</span>
                      </summary>
                      <p style="margin:10px 0 0;font-size:15px;color:var(--text-secondary);">${esc(cd.summary)}</p>
                      <div class="perspective-list">
                        ${(cd.perspectives || []).map((p) => `
                          <div class="perspective-row">
                            <span class="perspective-src">${esc(p.source)}</span>
                            <span style="color:var(--text-secondary);">${esc(p.view)}</span>
                          </div>
                        `).join("")}
                      </div>
                    </details>
                  `).join("")}
                </div>
              </div>
            ` : ""}
          </section>
        ` : ""}

        <!-- 06｜今晚值得打開的圖 (ALL Collapsed by Default, Lazy-Loaded on Expand!) -->
        ${(b.chart_candidates || []).length ? `
          <section class="section-block">
            <div class="section-header">
              <h2 class="section-title"><span class="section-kicker">06</span>今晚值得打開的圖</h2>
              <div class="filter-group">
                <button class="btn btn-sm" id="collapseAllChartsBtn">一鍵全部收合</button>
                <button class="btn btn-sm btn-primary" data-goto-tab="wall">前往完整機會圖牆 (${state.data.opportunities.length}) →</button>
              </div>
            </div>
            <div class="chart-accordion">
              ${b.chart_candidates.map((c) => {
                const isOpen = state.expandedCharts.has(c.id);
                const isFav = state.favs.has(c.id);
                const [tfL, tfS] = pairTFs(c);
                const mobMode = state.mobileChartTF[c.id] || "large";
                const creamCls = state.prefs.chartTheme === "cream" ? "cream-chart" : "";
                return `
                  <article class="chart-item ${isOpen ? "open" : ""}" data-chart-item="${esc(c.id)}">
                    <button class="chart-summary-row" type="button" data-toggle-chart="${esc(c.id)}" aria-expanded="${isOpen ? "true" : "false"}">
                      <div class="chart-row-left">
                        <div class="chart-title-line">
                          <span class="opp-symbol" style="font-size:20px;color:var(--gold);">${esc(c.symbol)}</span>
                          <span class="opp-name" style="font-size:16.5px;">${esc(c.company_name)}</span>
                          <span class="tag-pill">${esc((c.themes || [])[0] || c.sector)}</span>
                          <span class="mono" style="font-size:13px;font-weight:700;color:var(--accent);">RS ${c.rs ?? "--"}</span>
                          <span class="stage-badge" style="font-size:12px;">${esc(c.trend_stage)}</span>
                        </div>
                        <div class="chart-reason">${esc(c.one_line_reason)}</div>
                      </div>
                      <span class="btn btn-sm ${isOpen ? "active" : ""}" style="flex-shrink:0;">${isOpen ? "收合 ▲" : "展開 K 線 ▾"}</span>
                    </button>

                    ${isOpen ? `
                      <div class="chart-panel">
                        <div class="chart-panel-bar">
                          <div class="tf-switch-mobile" role="group" aria-label="手機週期切換">
                            <button class="btn btn-sm ${mobMode === "large" ? "active" : ""}" data-mob-tf="${esc(c.id)}:large">${tfL.toUpperCase()}</button>
                            <button class="btn btn-sm ${mobMode === "small" ? "active" : ""}" data-mob-tf="${esc(c.id)}:small">${tfS.toUpperCase()}</button>
                            <button class="btn btn-sm ${mobMode === "both" ? "active" : ""}" data-mob-tf="${esc(c.id)}:both">雙週期</button>
                          </div>
                          <div class="mono muted" style="font-size:12.5px;">
                            ${c.trend_score != null ? `Trend ${c.trend_score} · ` : ""}RVOL ${c.rvol ?? "--"} · ${esc(c.sudden_vol_note)}
                          </div>
                          <div class="filter-group">
                            <button class="btn btn-sm ${isFav ? "active" : ""}" data-toggle-fav="${esc(c.id)}">${isFav ? "★ 已加觀察" : "☆ 加入觀察清單"}</button>
                            <button class="btn btn-sm" data-open-lb="${esc(c.id)}">🔍 放大</button>
                            <a class="btn btn-sm" href="${esc(c.links.tradingview)}" target="_blank" rel="noopener">TradingView ↗</a>
                            <a class="btn btn-sm" href="${esc(c.links.market_radar)}" target="_blank" rel="noopener">Market Radar ↗</a>
                            <a class="btn btn-sm" href="${esc(c.links.rs_scanner)}" target="_blank" rel="noopener">RS Scanner ↗</a>
                          </div>
                        </div>

                        <div class="kline-pair">
                          <div class="kline-box ${creamCls} ${mobMode === "small" ? "mobile-hidden" : ""}" data-slot-id="${esc(c.id)}" data-slot-tf="${esc(tfL)}" data-open-lb="${esc(c.id)}">
                            <canvas></canvas>
                            <span class="kline-status-chip">${tfL.toUpperCase()} · 準備中</span>
                          </div>
                          <div class="kline-box ${creamCls} ${mobMode === "large" ? "mobile-hidden" : ""}" data-slot-id="${esc(c.id)}" data-slot-tf="${esc(tfS)}" data-open-lb="${esc(c.id)}">
                            <canvas></canvas>
                            <span class="kline-status-chip">${tfS.toUpperCase()} · 準備中</span>
                          </div>
                        </div>
                      </div>
                    ` : ""}
                  </article>
                `;
              }).join("")}
            </div>
          </section>
        ` : ""}

        <!-- 07｜昨天的研究，今天怎麼了？ -->
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title"><span class="section-kicker">07</span>昨天的研究，今天怎麼了？</h2>
            <span class="section-sub">
              🟢 ${rt.summary_counts?.supported || 0} 支持 · 🟡 ${rt.summary_counts?.tracking || 0} 追蹤 · 🔴 ${rt.summary_counts?.invalidated || 0} 失效 · ⚪ ${rt.summary_counts?.waiting_event || 0} 等待事件
            </span>
          </div>

          <div class="tracker-list">
            ${(rt.changed_items || []).length ? rt.changed_items.map(renderHypothesisCard).join("") : `
              <div class="tracker-card muted">今日既有研究假設狀態無重大變化；點擊下方可檢視所有持續追蹤項目。</div>
            `}
          </div>

          ${(rt.unchanged_items || []).length ? `
            <div style="margin-top:12px;">
              <button class="btn btn-sm" id="toggleUnchangedBtn">
                ${state.showUnchangedTracker ? "收合今日無變動項目 ▲" : `展開其餘 ${rt.unchanged_items.length} 項今日無變動追蹤紀錄 ▾`}
              </button>
              ${state.showUnchangedTracker ? `<div class="tracker-list" style="margin-top:12px;">${rt.unchanged_items.map(renderHypothesisCard).join("")}</div>` : ""}
            </div>
          ` : ""}
        </section>
      </div>
    `;
  }

  function renderHypothesisCard(h) {
    return `
      <article class="tracker-card">
        <div class="tracker-head">
          <h3 class="tracker-title">${esc(h.status_icon)} ${esc(h.title)}</h3>
          <span class="mono muted" style="font-size:12.5px;">首次提出 ${esc(h.first_proposed_date)} · 更新 ${esc(h.last_updated_date)}</span>
        </div>
        <p style="margin:0 0 8px;font-size:15px;color:var(--text-secondary);">${esc(h.original_hypothesis)}</p>
        <div class="muted" style="font-size:13.5px;">當時條件：${esc(h.market_context_at_proposal)}</div>

        <ul class="checklist-ul">
          ${(h.checklist || []).map((c) => {
            const cls = c.passed === true ? "yes" : c.passed === false ? "no" : "wait";
            const sym = c.passed === true ? "☑" : c.passed === false ? "☐" : "◌";
            return `
              <li class="check-li">
                <span class="check-icon ${cls}">${sym}</span>
                <span><strong>${esc(c.label)}</strong> <span class="muted" style="font-size:13.5px;">— ${esc(c.evidence_note)}</span></span>
              </li>
            `;
          }).join("")}
        </ul>

        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;border-top:1px solid var(--border);font-size:13.5px;">
          <div style="color:var(--neg);"><strong>失效條件：</strong>${esc((h.invalidation_conditions || []).join("；"))}</div>
          <div class="filter-group">
            ${(h.symbols || []).map((s) => `<button class="sym-pill" data-jump-sym="${esc(s)}">${esc(s)}</button>`).join("")}
          </div>
        </div>
      </article>
    `;
  }

  // ================= 02｜Opportunity Wall 機會圖牆 (100% V1.2 Parity) =================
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

  function renderStockMeters(o) {
    const tags = o.source_tags || [];
    const demo = tags.filter((s) => s.is_demo === true).length;
    const actual = tags.filter((s) => s.is_demo === false).length;
    const d = o.trend_metrics?.dist_ma30_pct;
    const threshold = state.data.trendConfig?.stage_thresholds?.overextended_ma30_pct;
    const over = isNumeric(d) && isNumeric(threshold) && Number(d) > Number(threshold);
    const intelNote = demo ? `含 ${demo} 則展示樣本 · ${actual} 則非展示` : tags.length ? `${tags.length} 則來源明細` : "無來源明細";

    return `
      <div class="ar-stock-meters">
        <div class="ar-score">
          <span class="ar-small muted">偏好走勢 /100</span>
          <div class="ar-value">${valueText(o.trend_score)}</div>
          ${meter(o.trend_score, "trend")}
        </div>
        <div class="ar-score">
          <span class="ar-small muted">RS /100</span>
          <div class="ar-value">${valueText(o.rs)} <small class="${Number(o.rs_d20) > 0 ? "pos" : Number(o.rs_d20) < 0 ? "neg" : "muted"}">${isNumeric(o.rs_d20) ? signedText(o.rs_d20) : ""}</small></div>
          ${meter(o.rs, "rs")}
        </div>
        <div class="ar-score">
          <span class="ar-small muted">情報強度 /100</span>
          <div class="ar-value">${valueText(o.intel_strength)}</div>
          ${meter(o.intel_strength, demo ? "demo" : "intel")}
          <span class="ar-small ${demo ? "warn" : "muted"}">${esc(intelNote)}</span>
        </div>
        <div class="ar-score">
          <span class="ar-small muted">MA30 乖離</span>
          <div class="ar-value ${over ? "warn" : ""}">${signedText(d, "%")}</div>
          <span class="ar-small ${over ? "warn" : "muted"}">${over ? "超過設定門檻" : isNumeric(d) ? "結構距離" : "無資料"}</span>
        </div>
      </div>
    `;
  }

  function renderKlinePairHTML(item) {
    const [tfLarge, tfSmall] = pairTFs(item);
    const isStacked = state.prefs.chartLayout === "stacked" || window.innerWidth <= 720;
    const isSingle = state.prefs.chartView === "single";
    const cls = `kline-pair ${isSingle ? "single" : isStacked ? "stacked" : ""}`;
    const creamCls = state.prefs.chartTheme === "cream" ? "cream-chart" : "";
    const tfs = isSingle ? [tfLarge] : [tfLarge, tfSmall];

    return `
      <div class="${cls}">
        ${tfs.map((tf) => `
          <div class="kline-box ${creamCls}" data-wall-slot="${esc(item.id)}" data-slot-tf="${esc(tf)}" data-open-lb="${esc(item.id)}" title="雙擊放大 K 線，拖曳可平移">
            <canvas></canvas>
            <span class="kline-tf-badge">${esc(tf.toUpperCase())}</span>
          </div>
        `).join("")}
      </div>
    `;
  }

  function renderOppCard(o) {
    const isQuick = state.prefs.wallMode === "quick";
    const isFav = state.favs.has(o.id);
    const inStudy = state.studyList.has(o.id);
    const mktCls = o.market === "TW" ? "tw" : o.market === "US" ? "us" : "crypto";
    const stageBroken = o.trend_stage === "結構破壞";
    const activeExp = state.expandedSources.has(o.id);
    const sv = o.trend_metrics?.recent_sudden_vol_level > 0 ? `⚡${o.trend_metrics.recent_sudden_vol_ratio}x` : "";

    return `
      <article class="opp-card ${isQuick ? "quick-scan" : ""} ${o.is_case_study ? "case-study" : ""}" data-card-id="${esc(o.id)}">
        <!-- Row 1: Favorite | Market | Symbol | Name | Price | Stage | Sudden Vol | TV -->
        <div class="opp-row1">
          <div class="opp-id-group">
            <button class="star-btn ${isFav ? "active" : ""}" data-toggle-fav="${esc(o.id)}" title="收藏標的">${isFav ? "★" : "☆"}</button>
            <span class="market-pill ${mktCls}">${esc(o.market)}</span>
            <span class="opp-symbol">${esc(o.symbol)}</span>
            <span class="opp-name">${esc(o.company_name)}</span>
            ${o.is_case_study ? `<span class="fact-badge infer">代表研究案例</span>` : ""}
            ${o.price != null ? `<span class="mono" style="font-size:15px;font-weight:700;">${o.price} <span class="${pctClass(o.ret_1d)}">${fmtPct(o.ret_1d)}</span></span>` : ""}
          </div>
          <div class="metrics-cluster">
            <span class="stage-badge ${stageBroken ? "broken" : ""}">${esc(o.trend_stage)}</span>
            ${sv ? `<span class="metric-chip" style="color:var(--warn);" title="近期日線突兀量 (本根量 ÷ 前一根量)">${sv}</span>` : ""}
            <a class="btn btn-sm" href="${tvUrl(o.tv_symbol)}" target="_blank" rel="noopener" title="在 TradingView 開啟">TV ↗</a>
          </div>
        </div>

        <!-- Row 2: Sector | Concept Themes | First Seen | Pure Technical -->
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

        <!-- 4 Independent Score Meters (V1.2 exact layout) -->
        ${renderStockMeters(o)}

        <!-- Dual K-Line Charts First (Price Structure Before Text) -->
        ${renderKlinePairHTML(o)}

        <!-- Expandable Why Watch Today -->
        <details class="ar-details"><summary>今日關注理由</summary><div class="why-box">${esc(o.why_today)}</div></details>

        <!-- Expandable Source Tags Drawer -->
        ${(o.source_tags || []).length ? `
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
            <button class="btn btn-sm" data-expand-src="${esc(o.id)}">${activeExp ? "收合來源" : "情報來源 · " + o.source_tags.length + " 則"} ${activeExp ? "▲" : "▼"}</button>
          </div>
          ${activeExp ? `
            <div class="source-drawer">
              ${o.source_tags.map((s) => `
                <div style="padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid var(--border);">
                  <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <strong>${esc(s.title)}</strong>
                    <span class="mono muted" style="font-size:12px;">${esc(String(s.published_at || "").slice(0, 10))} · ${s.access_level === "summary_only" ? "訂閱合規摘要" : "公開來源"}</span>
                  </div>
                  <p style="margin:4px 0 6px;">${esc(s.summary)}</p>
                  ${s.media_meta?.timestamps?.length ? `
                    <div style="margin-bottom:5px;">
                      ${s.media_meta.timestamps.map((ts) => `
                        <a class="ts-chip" href="${esc(ts.jump_url || s.source_url)}" target="_blank" rel="noopener">▶ ${esc(ts.timecode)} ${esc(ts.topic)}</a>
                      `).join("")}
                    </div>
                  ` : ""}
                  ${s.source_url ? `<a href="${esc(s.source_url)}" target="_blank" rel="noopener" style="font-size:12.5px;">前往原始出處 ↗</a>` : `<span class="muted" style="font-size:12px;">來源連結缺失</span>`}
                </div>
              `).join("")}
            </div>
          ` : ""}
        ` : ""}

        <!-- GPT & Gemini Views + Bull/Bear/Pending (Research Mode) -->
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
          <div class="research-only" style="font-size:14px;display:flex;flex-direction:column;gap:4px;background:var(--surface-tint);padding:10px 12px;border-radius:8px;border:1px solid var(--border);">
            ${o.bullish_thesis?.length ? `<div><strong class="pos">偏多：</strong>${esc(o.bullish_thesis.slice(0, 2).join("；"))}</div>` : ""}
            ${o.bearish_thesis?.length ? `<div><strong class="neg">反方：</strong>${esc(o.bearish_thesis.slice(0, 2).join("；"))}</div>` : ""}
            ${o.pending_verifications?.length ? `<div><strong class="warn">待驗證：</strong>${esc(o.pending_verifications.slice(0, 2).join("；"))}</div>` : ""}
          </div>
        ` : ""}
        ${(o.gpt_view || o.gemini_view || o.bullish_thesis?.length || o.bearish_thesis?.length || o.pending_verifications?.length) ? `</details>` : ""}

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
      <div class="wall-heading"><h1>機會圖牆</h1><span class="wall-count">${items.length} 檔 · 最新資料（一排一檔大雙圖）</span></div>
      <div class="ar-stage-counts">
        ${stages.map((s) => {
          const n = items.filter((o) => o.trend_stage === s).length;
          return `
            <button class="ar-stage-count ${state.filters.stage === s ? "selected" : ""}" data-stage-count="${esc(s)}" title="篩選${esc(s)}">
              <span>${esc(s)}</span>
              <strong>${n}</strong>
              ${meter(items.length ? (n / items.length) * 100 : 0, "trend")}
            </button>
          `;
        }).join("")}
      </div>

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

  // ================= 03–06 Secondary Tabs (Aligned with V1.2 Typography & Layout) =================
  function renderNarratives() {
    const stageMap = { emerging: "🌱 新興題材", accelerating: "🔥 加速升溫", leading: "🏆 持續領先", broadening: "🌊 板塊擴散", cooling: "❄️ 開始降溫" };
    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">NARRATIVE</span>跨市場概念族群資料庫（${state.data.narratives.length} 個主題）</h2>
          <span class="section-sub">點擊任一題材「展開圖牆」直接進入全族群雙週期掃圖</span>
        </div>
        <div class="narrative-grid">
          ${state.data.narratives.map((n) => {
            const qm = n.quant_metrics || {};
            return `
              <article class="soft-card" style="display:flex;flex-direction:column;gap:10px;">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
                  <div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <h3 style="margin:0;font-size:18px;">${esc(n.name)}</h3>
                      <span class="muted mono" style="font-size:12px;">${esc(n.en_name)}</span>
                      <span class="stage-badge" style="font-size:12px;">${stageMap[n.heat_stage] || n.heat_stage}</span>
                    </div>
                    <div class="muted" style="font-size:12.5px;margin-top:3px;">首次 ${esc(n.first_seen_date)} · 更新 ${esc(n.last_updated_date)}</div>
                  </div>
                  <button class="btn btn-sm btn-primary" data-open-theme="${esc(n.name)}">展開圖牆 →</button>
                </div>
                <p style="margin:0;font-size:14.5px;color:var(--text-secondary);">${esc(n.description)}</p>
                <div class="mono muted" style="font-size:12.5px;">RS ${qm.avg_rs ?? "--"} · 5日Δ ${qm.rs_delta_5d ?? "--"} · 50MA 廣度 ${qm.breadth_above_50ma_pct ?? "--"}% · 獨立來源 ${n.independent_sources_count}</div>
                <div style="font-size:13.5px;color:var(--text-secondary);">代表標的：<span class="mono">${esc((n.representative_symbols || []).join(", "))}</span></div>
              </article>
            `;
          }).join("")}
        </div>
      </div>
    `;
  }

  function renderResearch() {
    const r = state.data.research || {};
    const syn = r.synthesis || {};
    const renderBlock = (rep, title) => rep ? `
      <article class="soft-card" style="display:flex;flex-direction:column;gap:12px;">
        <div class="mono muted" style="font-size:12px;">${title} · 資料日 ${esc(rep.market_data_date)} · ${esc(rep.analyzed_at)}</div>
        <h3 style="margin:0;font-size:19px;">${esc(rep.headline)}</h3>
        <p style="margin:0;font-size:15px;color:var(--text-secondary);">${esc(rep.executive_summary)}</p>
        <div style="display:grid;gap:8px;">
          ${(rep.stock_theses || []).map((st) => `
            <div style="padding:10px 12px;border-radius:8px;background:var(--surface-tint);border:1px solid var(--border);font-size:14px;">
              <strong class="mono" style="color:var(--gold);">${esc(st.symbol)}</strong> ${esc(st.company_name || "")} · <span class="muted">${esc(st.stance)}</span>
              <div style="color:var(--text-secondary);margin-top:4px;">${esc(st.summary)}</div>
            </div>
          `).join("")}
        </div>
      </article>
    ` : `<article class="soft-card muted">${title}尚未匯入。</article>`;

    return `
      <div class="editorial-container">
        <div class="section-header"><h2 class="section-title"><span class="section-kicker">AI RESEARCH</span>GPT × Gemini 獨立雙軌研究</h2></div>
        <div class="soft-card" style="margin-bottom:16px;border-left:3px solid var(--gold);">
          <div style="font-weight:700;color:var(--gold);margin-bottom:8px;">共識與分歧摘要</div>
          <div style="font-size:15px;color:var(--text-secondary);display:grid;gap:6px;">
            ${(syn.consensus || []).map((c) => `<div><span class="pos">✓</span> ${esc(c)}</div>`).join("")}
            ${(syn.divergences || []).slice(0, 4).map((d) => `<div><span class="neg">⚡</span> ${esc(d)}</div>`).join("")}
          </div>
        </div>
        <div class="story-list">
          ${renderBlock(r.gpt_latest, "GPT (Astra) 量化與技術結構")}
          ${renderBlock(r.gemini_latest, "Gemini (G) 基本面與供應鏈")}
        </div>
      </div>
    `;
  }

  function renderSources() {
    const cleanSources = state.data.sources.filter((x) => x.verification_status !== "demo_fixture" && !String(x.intelligence_id || "").includes("_demo"));
    const platforms = [...new Set(cleanSources.map((x) => x.source_platform))];
    const symFilter = state.filters.srcSymbol.trim().toUpperCase();
    const list = cleanSources.filter((x) => {
      if (state.filters.srcPlatform !== "ALL" && x.source_platform !== state.filters.srcPlatform) return false;
      if (state.filters.srcClaim !== "ALL" && (x.claim_status || "author_opinion") !== state.filters.srcClaim) return false;
      if (symFilter && !`${x.symbol} ${(x.related_symbols || []).join(" ")} ${x.title} ${x.summary}`.toUpperCase().includes(symFilter)) return false;
      return true;
    });

    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">SOURCES</span>情報來源資料庫 (${list.length})</h2>
          <span class="section-sub">格式完整度與消息查證狀態分開管理</span>
        </div>
        <div class="wall-toolbar">
          <div class="filter-group">
            <select class="select-ctrl" id="srcPlatSel">
              <option value="ALL">全部平台</option>
              ${platforms.map((p) => `<option value="${esc(p)}" ${state.filters.srcPlatform === p ? "selected" : ""}>${esc(p)}</option>`).join("")}
            </select>
            <select class="select-ctrl" id="srcClaimSel">
              <option value="ALL">全部查證狀態</option>
              <option value="verified" ${state.filters.srcClaim === "verified" ? "selected" : ""}>已查證</option>
              <option value="partially_verified" ${state.filters.srcClaim === "partially_verified" ? "selected" : ""}>部分查證</option>
              <option value="author_opinion" ${state.filters.srcClaim === "author_opinion" ? "selected" : ""}>作者觀點</option>
              <option value="social_rumor" ${state.filters.srcClaim === "social_rumor" ? "selected" : ""}>社群傳聞</option>
              <option value="insufficient_data" ${state.filters.srcClaim === "insufficient_data" ? "selected" : ""}>資料不足</option>
            </select>
            ${symFilter ? `<span class="fact-badge infer">標的篩選：${esc(symFilter)}</span><button class="btn btn-sm" id="clearSrcSymBtn">✕ 清除</button>` : ""}
          </div>
        </div>
        <div class="story-list">
          ${list.map((it) => `
            <article class="soft-card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
                <div class="filter-group">
                  <span class="fact-badge infer">${esc(it.source_platform)} · ${esc(it.source_account)}</span>
                  <span class="claim-badge ${esc(it.claim_status || "author_opinion")}">${esc(it.claim_status_label || it.verification_status)}</span>
                  ${it.schema_completeness && it.schema_completeness !== "complete" ? `<span class="tag-pill">格式：${esc(it.schema_completeness)}</span>` : ""}
                </div>
                <span class="mono muted" style="font-size:12.5px;">發布 ${esc(String(it.published_at || "").slice(0, 10))}</span>
              </div>
              <h3 style="margin:0 0 6px;font-size:18px;">${esc(it.title)}</h3>
              <p style="margin:0 0 10px;font-size:15px;color:var(--text-secondary);">${esc(it.summary)}</p>
              ${it.source_url ? `<a href="${esc(it.source_url)}" target="_blank" rel="noopener" style="font-size:13.5px;">前往原始連結 ↗</a>` : ""}
            </article>
          `).join("")}
        </div>
      </div>
    `;
  }

  function renderHistory() {
    const h = state.data.history || {};
    const st = h.summary_stats || {};
    const recs = h.records || [];
    return `
      <div class="editorial-container">
        <div class="section-header">
          <h2 class="section-title"><span class="section-kicker">HISTORY</span>不可回溯首次發現歷史驗證</h2>
          <span class="section-sub">累計 ${st.total_records || 0} 筆 · 20日勝率 ${st.win_rate_20d_pct ?? "--"}% · 保留 ${st.broken_or_failed_count || 0} 筆結構破壞案例</span>
        </div>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>標的</th><th>首次發現日 & 價格</th><th>偏好 / 突兀量 / 破壞</th><th>5D / 20D</th><th>MFE / MAE</th><th>狀態</th></tr></thead>
            <tbody>
              ${recs.slice(0, 30).map((r) => `
                <tr>
                  <td><strong class="mono" style="color:var(--gold);">${esc(r.symbol)}</strong> ${esc(r.company_name)}</td>
                  <td class="mono">${esc(r.discovery_date)} · ${r.discovery_price ?? "--"}</td>
                  <td class="mono" style="font-size:12.5px;">${esc(r.first_preferred_trend_at || "--")} / ${esc(r.first_sudden_vol_at || "--")} / ${esc(r.breakdown_at || "--")}</td>
                  <td class="mono">${r.ret_5d ?? "--"}% / <strong>${r.ret_20d ?? "--"}%</strong></td>
                  <td class="mono"><span class="pos">${r.mfe_pct ?? "--"}%</span> / <span class="neg">${r.mae_pct ?? "--"}%</span></td>
                  <td><span class="stage-badge ${r.outcome_status === "broken" || r.outcome_status === "failed" ? "broken" : ""}">${esc(r.outcome_status)}</span></td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ================= Lightbox (100% V1.2 & RS Scanner Parity) =================
  function openLightbox(oppId, forcedMode = "dual") {
    const visible = state.tab === "wall" ? getFilteredOpportunities() : state.data.opportunities;
    let idx = visible.findIndex((o) => o.id === oppId);
    let items = visible;
    if (idx < 0) {
      items = state.data.briefV2?.chart_candidates || [];
      idx = items.findIndex((o) => o.id === oppId);
    }
    if (idx < 0) return;

    state.lightbox.savedScrollY = window.scrollY;
    state.lightbox.items = items;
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
    const [tfLarge, tfSmall] = pairTFs(item);
    const tfs = state.lightbox.mode === "large" ? [tfLarge] : state.lightbox.mode === "small" ? [tfSmall] : [tfLarge, tfSmall];
    const creamCls = state.prefs.chartTheme === "cream" ? "cream-chart" : "";

    document.getElementById("lightboxHeading").innerHTML = `
      <span class="mono">${esc(item.symbol)}</span> ${esc(item.company_name)}
      <span class="muted" style="font-size:13px;margin-left:8px;">
        Trend ${item.trend_score ?? "--"} (${esc(item.trend_stage)}) · RS ${item.rs ?? "--"} · (${state.lightbox.index + 1}/${state.lightbox.items.length})
      </span>
      <a class="btn btn-sm" style="margin-left:8px;" href="${tvUrl(item.tv_symbol)}" target="_blank" rel="noopener">TradingView ↗</a>
    `;

    const body = document.getElementById("lightboxBody");
    body.innerHTML = `
      <div class="why-box" style="margin-bottom:10px;">${esc(item.why_today || item.one_line_reason || "")}</div>
      <div class="kline-pair ${tfs.length === 1 ? "single" : ""}">
        ${tfs.map((tf) => `
          <div class="kline-box lightbox-chart-box ${creamCls}" data-lb-slot-tf="${esc(tf)}">
            <canvas></canvas>
            <span class="kline-tf-badge">${esc(tf.toUpperCase())}</span>
          </div>
        `).join("")}
      </div>
    `;

    await Promise.all(tfs.map((tf) => {
      const slot = body.querySelector(`[data-lb-slot-tf="${tf}"]`);
      return slot ? window.AlphaKlineV2.mountSlot(slot, item, tf, state.prefs) : null;
    }));
  }

  // ================= Mount Visible Charts (Expanded Brief + Lazy Wall) =================
  function mountExpandedBriefCharts() {
    const map = new Map((state.data.briefV2?.chart_candidates || []).map((c) => [c.id, c]));
    const isMobile = window.innerWidth <= 720;
    document.querySelectorAll(".kline-box[data-slot-id]").forEach((slot) => {
      if (isMobile && slot.classList.contains("mobile-hidden")) return;
      const canvas = slot.querySelector("canvas");
      if (canvas && canvas._chartCtx) return;
      const item = map.get(slot.dataset.slotId);
      const tf = slot.dataset.slotTf;
      if (item && tf) window.AlphaKlineV2.mountSlot(slot, item, tf, state.prefs);
    });
  }

  function mountWallChartsLazy() {
    if (state.observer) state.observer.disconnect();
    const map = new Map(state.data.opportunities.map((o) => [o.id, o]));
    state.observer = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        const slot = e.target;
        state.observer.unobserve(slot);
        const item = map.get(slot.dataset.wallSlot);
        if (item) window.AlphaKlineV2.mountSlot(slot, item, slot.dataset.slotTf, state.prefs);
      });
    }, { rootMargin: "240px 0px" });
    document.querySelectorAll(".kline-box[data-wall-slot]").forEach((s) => state.observer.observe(s));
  }

  // ================= Render & Event Wiring =================
  function render() {
    const root = document.getElementById("appRoot");
    if (state.tab === "brief") root.innerHTML = renderBriefV2();
    else if (state.tab === "wall") root.innerHTML = renderWall();
    else if (state.tab === "narratives") root.innerHTML = renderNarratives();
    else if (state.tab === "research") root.innerHTML = renderResearch();
    else if (state.tab === "sources") root.innerHTML = renderSources();
    else if (state.tab === "history") root.innerHTML = renderHistory();

    bindDynamic();
    if (state.tab === "brief") mountExpandedBriefCharts();
    if (state.tab === "wall") mountWallChartsLazy();
  }

  function switchTab(t) {
    state.scrollByTab[state.tab] = window.scrollY;
    state.tab = t;
    document.querySelectorAll(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    render();
    window.scrollTo({ top: state.scrollByTab[t] || 0, behavior: "instant" });
  }

  function bindDynamic() {
    const root = document.getElementById("appRoot");

    root.querySelectorAll("[data-goto-tab]").forEach((b) => { b.onclick = () => switchTab(b.dataset.gotoTab); });
    root.querySelectorAll("[data-open-theme]").forEach((b) => {
      b.onclick = () => { state.filters.theme = b.dataset.openTheme; switchTab("wall"); };
    });
    root.querySelectorAll("[data-jump-sym]").forEach((b) => {
      b.onclick = () => {
        const raw = b.dataset.jumpSym || "";
        const sym = raw.includes(":") ? raw.split(":")[1] : raw;
        state.filters.search = sym;
        const gs = document.getElementById("globalSearch");
        if (gs) gs.value = sym;
        state.filters.theme = "ALL";
        switchTab("wall");
      };
    });
    root.querySelectorAll("[data-toggle-story]").forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.toggleStory;
        if (state.expandedStories.has(id)) state.expandedStories.delete(id);
        else state.expandedStories.add(id);
        render();
      };
    });
    root.querySelectorAll("[data-toggle-chart]").forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.toggleChart;
        if (state.expandedCharts.has(id)) state.expandedCharts.delete(id);
        else state.expandedCharts.add(id);
        render();
      };
    });
    root.querySelectorAll("[data-mob-tf]").forEach((b) => {
      b.onclick = () => {
        const [id, mode] = b.dataset.mobTf.split(":");
        state.mobileChartTF[id] = mode;
        render();
      };
    });
    root.querySelectorAll("[data-toggle-fav]").forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.toggleFav;
        if (state.favs.has(id)) { state.favs.delete(id); toast("已移出收藏"); }
        else { state.favs.add(id); toast("已加入收藏"); }
        saveFavs();
        render();
      };
    });
    root.querySelectorAll("[data-toggle-study]").forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.toggleStudy;
        if (state.studyList.has(id)) { state.studyList.delete(id); toast("已移出研究清單"); }
        else { state.studyList.add(id); toast("已加入研究清單"); }
        saveStudyList();
        render();
      };
    });
    root.querySelectorAll("[data-expand-src]").forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.expandSrc;
        if (state.expandedSources.has(id)) state.expandedSources.delete(id);
        else state.expandedSources.add(id);
        render();
      };
    });
    root.querySelectorAll("[data-copy-tv]").forEach((b) => {
      b.onclick = () => {
        navigator.clipboard?.writeText(b.dataset.copyTv || "");
        toast(`已複製 ${b.dataset.copyTv}`);
      };
    });
    root.querySelectorAll("[data-view-sym-intel]").forEach((b) => {
      b.onclick = () => {
        state.filters.srcSymbol = b.dataset.viewSymIntel;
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

    // Brief controls
    const collapseAll = document.getElementById("collapseAllChartsBtn");
    if (collapseAll) collapseAll.onclick = () => { state.expandedCharts.clear(); render(); toast("已全部收合 K 線"); };
    const togDiff = document.getElementById("toggleDiffBtn");
    if (togDiff) togDiff.onclick = () => { state.showYesterdayDiff = !state.showYesterdayDiff; render(); };
    const togUnch = document.getElementById("toggleUnchangedBtn");
    if (togUnch) togUnch.onclick = () => { state.showUnchangedTracker = !state.showUnchangedTracker; render(); };

    const copyBtn = document.getElementById("copyV2BriefBtn");
    if (copyBtn) {
      copyBtn.onclick = () => {
        const b = state.data.briefV2;
        const lines = [
          `# Alpha Radar 市場晚報 (${b.brief_date})`,
          `## ${b.editorial_headline.title}`,
          b.editorial_headline.core_conclusion,
          "",
          "### 今日市場故事",
          ...(b.market_stories || []).map((s, i) => `${i + 1}. ${s.headline}\n   ${s.one_line_summary}`),
          "",
          "### 今晚值得打開的圖",
          ...(b.chart_candidates || []).map((c) => `- ${c.tv_symbol} ${c.company_name} (${c.trend_stage}, RS ${c.rs ?? "--"})：${c.one_line_reason}`),
        ].join("\n");
        navigator.clipboard?.writeText(lines);
        toast("已複製今晚市場晚報全文");
      };
    }

    const dates = state.data.manifest?.available_brief_v2_dates || [];
    root.querySelectorAll("[data-date-preset]").forEach((btn) => {
      btn.onclick = () => {
        const p = btn.dataset.datePreset;
        if (p === "today" && dates[0]) loadBriefByDate(dates[0], "today");
        else if (p === "yesterday") {
          if (dates[1]) loadBriefByDate(dates[1], "yesterday");
          else toast("目前僅收錄今日 V2 晚報，明日更新後可一鍵切換昨日");
        } else if (p === "week") {
          toast(`近 7 日已收錄 ${dates.length} 份不可回溯晚報快照，可從右側日曆選擇`);
        }
      };
    });
    const dSel = document.getElementById("v2DateSelect");
    if (dSel) dSel.onchange = () => loadBriefByDate(dSel.value, "calendar");

    // Wall controls (100% V1.2 parity)
    root.querySelectorAll("[data-stage-count]").forEach((b) => {
      b.onclick = () => {
        state.filters.stage = state.filters.stage === b.dataset.stageCount ? "ALL" : b.dataset.stageCount;
        render();
      };
    });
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
    bindSel("srcPlatSel", "srcPlatform");
    bindSel("srcClaimSel", "srcClaim");

    const clearTheme = document.getElementById("clearThemeFilterBtn");
    if (clearTheme) clearTheme.onclick = () => { state.filters.theme = "ALL"; render(); };
    const clearSrcSym = document.getElementById("clearSrcSymBtn");
    if (clearSrcSym) clearSrcSym.onclick = () => { state.filters.srcSymbol = ""; render(); };

    const togWallMode = document.getElementById("toggleWallModeBtn");
    if (togWallMode) {
      togWallMode.onclick = () => {
        state.prefs.wallMode = state.prefs.wallMode === "quick" ? "research" : "quick";
        savePrefs(); render();
        toast(state.prefs.wallMode === "quick" ? "已切換為快速掃圖模式" : "已切換為完整研究模式");
      };
    }
    const qTheme = document.getElementById("quickChartThemeBtn");
    if (qTheme) {
      qTheme.onclick = () => {
        state.prefs.chartTheme = state.prefs.chartTheme === "cream" ? "dark" : "cream";
        savePrefs(); applyCSSVars(); render();
      };
    }
    const qLayout = document.getElementById("quickChartLayoutBtn");
    if (qLayout) {
      qLayout.onclick = () => {
        state.prefs.chartLayout = state.prefs.chartLayout === "stacked" ? "side" : "stacked";
        savePrefs(); render();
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
  }

  // ================= Modals & Global Bindings (Exact V1.2) =================
  function openModal(title, html) {
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = html;
    document.getElementById("modalBackdrop").classList.add("open");
  }
  function closeModal() { document.getElementById("modalBackdrop").classList.remove("open"); }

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
          <input id="setChartH" type="number" min="180" max="460" step="10" value="${p.chartHeight || 320}">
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
      savePrefs(); applyCSSVars(); closeModal(); render();
      toast("已恢復預設設定");
    };
    document.getElementById("savePrefsBtn").onclick = () => {
      const maArr = document.getElementById("setMaPeriods").value.split(",").map((x) => parseInt(x.trim(), 10)).filter((n) => n > 0).slice(0, 3);
      state.prefs.chartTheme = document.getElementById("setChartTheme").value;
      state.prefs.maType = document.getElementById("setMaType").value;
      state.prefs.maPeriods = maArr.length ? maArr : [30, 45, 60];
      state.prefs.timezone = document.getElementById("setTz").value;
      state.prefs.mult1 = Math.max(1.2, parseFloat(document.getElementById("setMult1").value) || 2.5);
      state.prefs.mult2 = Math.max(state.prefs.mult1 + 0.5, parseFloat(document.getElementById("setMult2").value) || 5.0);
      state.prefs.chartHeight = Math.max(180, Math.min(460, parseInt(document.getElementById("setChartH").value, 10) || 320));
      state.prefs.chartLayout = document.getElementById("setLayout").value;
      state.prefs.chartView = document.getElementById("setView").value;
      state.prefs.stockProxyUrl = document.getElementById("setProxy").value.trim() || window.AlphaKlineV2.DEFAULT_STOCK_PROXY;
      savePrefs(); applyCSSVars(); closeModal(); render();
      toast("圖表與介面設定已保存");
    };
  }

  function bindGlobal() {
    document.getElementById("brandHomeBtn").onclick = () => switchTab("brief");
    document.querySelectorAll(".nav-tab").forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

    const gs = document.getElementById("globalSearch");
    if (gs) {
      gs.oninput = () => {
        state.filters.search = gs.value;
        if (state.tab === "brief" && gs.value.trim()) switchTab("wall");
        else render();
      };
    }

    const favBtn = document.getElementById("favFilterBtn");
    if (favBtn) {
      favBtn.onclick = () => {
        state.filters.onlyFavs = !state.filters.onlyFavs;
        favBtn.classList.toggle("active", state.filters.onlyFavs);
        if (state.tab !== "wall") switchTab("wall");
        else render();
        toast(state.filters.onlyFavs ? "僅顯示收藏標的" : "顯示全部標的");
      };
    }

    document.getElementById("klineThemeBtn").onclick = () => {
      state.prefs.chartTheme = state.prefs.chartTheme === "cream" ? "dark" : "cream";
      savePrefs(); applyCSSVars();
      document.querySelectorAll(".kline-box").forEach((box) => box.classList.toggle("cream-chart", state.prefs.chartTheme === "cream"));
      window.AlphaKlineV2.redrawVisible(state.prefs);
      toast(`已切換為${state.prefs.chartTheme === "cream" ? "淺色米黃" : "深色"} K 線`);
    };

    document.getElementById("settingsBtn").onclick = openSettingsModal;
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

    window.addEventListener("keydown", (e) => {
      if (state.lightbox.index >= 0) {
        if (e.key === "Escape") closeLightbox();
        else if (e.key === "ArrowLeft" && state.lightbox.index > 0) { state.lightbox.index--; renderLightbox(); }
        else if (e.key === "ArrowRight" && state.lightbox.index < state.lightbox.items.length - 1) { state.lightbox.index++; renderLightbox(); }
      } else if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) {
        e.preventDefault();
        document.getElementById("globalSearch")?.focus();
      }
    });

    window.addEventListener("resize", () => {
      clearTimeout(window._v2rt);
      window._v2rt = setTimeout(() => {
        if (state.tab === "brief") mountExpandedBriefCharts();
        window.AlphaKlineV2.redrawVisible(state.prefs);
      }, 180);
    });
  }

  async function init() {
    applyCSSVars();
    saveFavs();
    bindGlobal();
    try {
      await fetchData();
      render();
    } catch (e) {
      document.getElementById("appRoot").innerHTML = `<div class="loading-box">資料載入失敗：${esc(e.message)}</div>`;
    }
  }

  init();
})();
