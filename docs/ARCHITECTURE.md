# Alpha Radar｜系統架構、資料庫規格與跨 AI 協作手冊

## 1. 三站獨立生態系與資料共用架構

| 網站 | 網址 | 核心定位 | 共用關係 |
| :--- | :--- | :--- | :--- |
| **Market Radar** | https://wyverner2005.github.io/market-radar/ | 台美股板塊輪動、RS 排名、市場廣度、成交額占比、1D/1H 快照 | 提供客觀量化數據 (`latest_tw.json` / `latest_us.json` / `global.json`) 與 K 線分片快取 (`charts/{tw,us}/s*.json`) |
| **RS Scanner** | https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html | 技術結構掃描、雙週期 K 線、突兀量、觀察清單、30M/4H/1D 升級事件 | 提供即時掃描事件 (`scanner-events.json` / `steady-expansion.json`)、K 線繪圖規格與台美股 Cloudflare Worker Proxy |
| **Alpha Radar** | https://wyverner2005.github.io/alpha-radar/ | 跨市場情報整合、概念敘事、雙 AI 獨立研究、偏好走勢辨識、每日五分鐘、不可回溯歷史驗證 | 唯讀引用上述兩站資料與繪圖邏輯；完全不修改或干擾既有兩站功能 |

## 2. Data-Driven Architecture（零手動改 HTML）

```
[Grok / Muse / GPT / Gemini / 手動匯入]
        │  (統一 JSON Schema v1.0.0)
        ▼
[Google Drive: Alpha Radar/01..08, 12]   <── 私人全文/截圖僅存 13_Private_Raw_NoSync（絕不同步）
        │  (scripts/drive_sync.py 或手動放 inbox/incoming/)
        ▼
[python3 scripts/update_alpha_radar.py]
  ├─ 1. Schema 驗證 (scripts/schema_validator.py)
  ├─ 2. 跨來源事件去重與聚類 (scripts/dedup.py)
  ├─ 3. SQLite 增量更新與不可回溯首次發現登錄 (scripts/db.py)
  ├─ 4. 同步 Market Radar 全市場行情 + RS Scanner 事件 (scripts/market_sync.py)
  ├─ 5. 全市場 Trend Quality Score 獨立評分 (scripts/trend_scorer.py)
  ├─ 6. 題材/板塊匹配與歷史前瞻報酬回測 (Walk-Forward, 無未來洩漏)
  └─ 7. 發布前隱私與付費內容防洩漏閘門 (Pre-Publish Gate)
        │
        ▼
[site/data/*.json + site/data/charts/*.json]
        │  (GitHub Actions 自動部署)
        ▼
[GitHub Pages: https://wyverner2005.github.io/alpha-radar/]
```

## 3. Google Drive 跨 AI 情報交換資料夾規格

根目錄：`Alpha Radar/`

| 資料夾 | 用途 | 標準檔名規則 | 是否同步至公開 Repo |
| :--- | :--- | :--- | :---: |
| `00_System/` | Schema、設定檔、維護手冊、Drive manifest | `*.json` / `*.md` | 否 |
| `01_Grok_X/` | Grok X 全球市場與加密敘事 | `YYYY-MM-DD_grok_x.json` | 是（公開安全摘要） |
| `02_Muse_Meta/` | Muse Threads / FB / IG 情報 | `YYYY-MM-DD_muse_meta.json` | 是 |
| `03_Podcast/` | Podcast 摘要與時間戳記（股癌等） | `YYYY-MM-DD_podcast_<show>.json` | 是 |
| `04_YouTube/` | YouTube 摘要與時間戳記（韭菜畢業班等） | `YYYY-MM-DD_youtube_<channel>.json` | 是 |
| `05_Vocus/` | Vocus 訂閱來源**合規摘要**（摩股資本、邏輯投資） | `YYYY-MM-DD_vocus_<author>.json` | 是（強制 `summary_only`，禁止原文） |
| `06_Substack/` | Substack 晨讀**合規摘要**（大叔美股筆記） | `YYYY-MM-DD_substack_<author>.json` | 是（強制 `summary_only`，禁止原文） |
| `07_GPT_Research/` | GPT (Astra) 量化輪動與反方觀點報告 | `YYYY-MM-DD_gpt_research.json` | 是 |
| `08_Gemini_Research/` | Gemini (G) 基本面、財報與供應鏈報告 | `YYYY-MM-DD_gemini_research.json` | 是 |
| `09_Market_Data/` | Market Radar / RS Scanner 快照備份 | `YYYY-MM-DD_*.json` | 否 |
| `10_Daily_Brief/` | 每日市場五分鐘 JSON / Markdown 歸檔 | `YYYY-MM-DD_daily_brief.json` | 是 |
| `11_History/` | SQLite 資料庫定期備份與歷史回測報表 | `alpha_radar_YYYY-MM.sqlite` | 否 |
| `12_Manual_Input/` | 手動貼上素材（待 Muse 轉標準 JSON） | 任意 `.md` / `.txt` / `.json` | 否（轉標準後入 `inbox/incoming/`） |
| `13_Private_Raw_NoSync/` | 訂閱原文、截圖、私人筆記 | 任意 | **嚴禁同步（程式強制略過）** |

## 4. 各 AI 讀寫 Google Drive 能力實況與替代方案

| AI | 直接讀寫 Google Drive 能力 | 建議匯出／交換路徑 |
| :--- | :--- | :--- |
| **Grok** | 無法直接寫入 Google Drive | 產出標準 JSON 程式碼區塊 → 由使用者或 Muse 複製存檔至 `01_Grok_X/` 或 `inbox/incoming/` |
| **GPT (Astra)** | 僅能有限讀取連結檔案，無法穩定背景寫入 Drive | 產出標準 JSON → 存檔至 `06_Substack/` / `07_GPT_Research/`，或於網站「AI 研究」頁直接貼上驗證匯入 |
| **Gemini (G)** | Antigravity / Workspace 環境可直接透過 `gdrive` CLI 讀寫 | 直接寫入 `08_Gemini_Research/` 或 repo `inbox/incoming/` |
| **Muse** | 擔任每日主要執行者，可直接操作本機檔案、Drive 與執行 Python | 執行 `python3 scripts/update_alpha_radar.py` 一鍵整合、驗證、去重並推送 GitHub |

## 5. 獨立 Trend Quality Score 規格（滿分 100 分，可於 `config/trend_score_config.json` 調整）

1. **均線多頭排列 (`MA30 > MA45 > MA60`)**：15 分
2. **三條均線同步上揚（斜率與平滑度）**：15 分
3. **均線間距規律且接近等距擴張（ATR 標準化間距、gap ratio、變異係數 CV）**：20 分
4. **價格沿均線階梯式推進（高點/低點推進、站上 MA30 比例、健康乖離）**：20 分
5. **回調深度與整理品質（不破 MA45、下跌量縮、波動收斂）**：15 分
6. **突破關鍵位置突兀量（嚴格採用 RS Scanner `本根量 ÷ 前一根量` ≥ 2.5x / 5x）**：10 分
7. **雙週期結構一致（台美股 1H 同向多頭排列）**：5 分

六大觀察階段：`結構萌芽`、`偏好走勢`、`結構升級`、`突破後回踩`、`趨勢加速`、`結構破壞`。

## 6. 隱私與訂閱合規防護（Pre-Publish Privacy Gate）

- Vocus / Substack 來源強制使用 `access_level: "summary_only"`。
- 公開站僅顯示：作者、標題、發布日期、原始連結、相關產業/代號、自行歸納核心重點（≤1000字）、催化劑、待驗證事項與 AI 延伸研究。
- `scripts/schema_validator.py` 在寫入 `site/data/` 前會掃描全部輸出：凡包含 `access_level == "private_only"`、禁止欄位（`raw_full_text`, `paid_screenshot`, `api_key` 等）或金鑰/Base64 截圖格式，直接阻斷發布。

## 7. 每月預估維護費用與 Token 成本

| 項目 | 預估費用（USD / 月） | 說明 |
| :--- | :---: | :--- |
| GitHub Repository + GitHub Pages | $0 | 公開靜態網站免費 |
| GitHub Actions 排程（每日 3 次，每次 <30 秒） | $0 | 公開 Repo 免費額度無上限 |
| Google Drive（個人帳號） | $0 | 純文字 JSON 每年 < 50 MB |
| Market Radar / RS Scanner / Binance 行情 | $0 | 完全共用既有快取與免費公開 API |
| Cloudflare Worker Stock Proxy | $0 | 共用既有 RS Scanner Worker 免費額度 |
| 每日 LLM Token（由 Muse/GPT/Grok/Gemini 既有訂閱執行） | $0 額外 API 費 | 量化掃描、去重、DB、網站建置全為純 Python 程式，零付費 API 呼叫 |
| **每月額外新增維運費用合計** | **$0 / 月** | 僅消耗既有 AI 對話額度（純程式處理減少約 75% 重複 Token 消耗） |

## 8. 目前技術限制與對應解決方案

1. **台美股 1H 歷史覆蓋率**：Market Radar 預先快取全市場前 220 強領袖股之 `1H` K 線；針對新入選但未在快取內的標的，前端自動透過 RS Stock Proxy (`rs-stock-proxy.wyverner2005.workers.dev`) 即時補抓，亦可執行 `python3 scripts/update_alpha_radar.py --backfill-1h`。無法取得時誠實標示缺漏，絕不補假 K 線。
2. **社群平台反爬蟲與授權限制（X / Threads / Vocus / Substack）**：不在 GitHub Actions 內寫死未授權爬蟲或 Cookie；改採各 AI 依授權產出結構化 JSON + 手動匯入替代方案。
3. **跨來源領先性統計樣本數**：需累積至少 30 個交易日以上之真實首次發現紀錄，來源領先/落後統計才具統計顯著性；目前系統已建立不可回溯 SQLite 欄位開始累積。

---

## 9. Alpha Radar V2 晚報架構升級（正式部署於根目錄 `/`；V1.2 歸檔於 `/v1/`）

### 9.1 產品定位與三站分工
- **Market Radar**：市場量化、板塊輪動、資金流向完整排名。
- **Alpha Radar V2**：每天晚上五分鐘的**私人金融研究晚報**（市場故事、概念精讀、X 社群敘事、資金輪動提醒、預設縮合延遲載入 K 線、跨日研究假設追蹤），同時保留完整 V1.2 風格之「機會圖牆」。
- **RS Scanner**：技術結構、偏好走勢、交易執行前篩選。

### 9.2 V2 核心資料與後端升級
1. **格式完整度與消息查證狀態分離（`scripts/normalizer.py`）**：
   - 獨立記錄 `schema_completeness`（`complete` / `partial_normalized` / `minimal` + `missing_optional_fields`）與 `claim_status`（`verified` / `partially_verified` / `author_opinion` / `social_rumor` / `insufficient_data`）。
   - 徹底解決 Grok X 情報因缺少選填陣列而被誤標為 `data_missing` 的問題，且**絕不為通過驗證而虛構缺失欄位**。
2. **V2 晚報資料引擎（`scripts/brief_v2_builder.py` → `site/data/brief_v2_latest.json` & `briefs_v2/YYYY-MM-DD.json`）**：
   - 輸出 10 個結構化欄位：`editorial_headline`、`market_stories`、`featured_insights`（含 `flow_chain` / `comparison_matrix` 圖解）、`social_highlights`、`rotation_alerts`、`consensus_divergence`、`chart_candidates`、`research_tracker`、`changes_since_yesterday`、`source_freshness`。
   - 支援 Muse 以 `inbox/incoming/YYYY-MM-DD_editorial_v2.json` 進行選題與文字覆寫，同時維持所有量化指標、K 線結構驗證與假設勾選由 Python 確定性計算。
3. **跨日期研究假設追蹤（SQLite `research_hypotheses` + `hypothesis_updates` + `config/research_hypotheses.json`）**：
   - 每日依真實 1D／1H K 線與法人數據自動比對勾選條件，僅在狀態或勾選結果出現實質變化時推上晚報首頁，其餘自動縮合保留歷史查詢。
4. **強健版延遲載入 K 線引擎（`site/kline-v2.js`）**：
   - 首頁「06 今晚值得打開的圖」預設全部縮合，點擊展開才載入；具備請求去重、指數退避重試、單圖來源標籤、單圖錯誤隔離與重試按鈕、手機端大／小週期切換與一鍵全部收合。
5. **每日 Asia/Taipei 協作節奏（無重複排程）**：
   - **20:00 TST**：GPT（大叔美股＋量化反方）、Grok（X 社群敘事）、Gemini（YouTube/Podcast＋基本面與供應鏈）。
   - **21:00 TST**：Muse（Vocus/Meta＋Drive 整合＋晚報選題與發布；詳見 `docs/prompt_muse_v2_2100.md`）。

