# Muse 每日維護與操作手冊（MUSE_RUNBOOK）

> 定位：Alpha Radar 採 **Data-Driven Architecture**。網站 HTML/CSS/JS 為固定模板，**Muse 不需要修改任何前端程式碼**，只需負責情報整理、產出標準 JSON，並執行統一更新腳本即可完成全站更新。

---

## 一、每日標準執行流程（約 3–5 分鐘）

### Step 1：收集與產出當日情報 JSON
將當日整理完成之情報 JSON（依 `schema/intelligence.schema.json` v1.0.0）放入以下任一位置：
- **本機專案收件匣**：`inbox/incoming/`
- **或 Google Drive 對應子資料夾**（使用 `--sync-drive` 自動拉取）：
  - `Alpha Radar/01_Grok_X/YYYY-MM-DD_grok_x.json`
  - `Alpha Radar/02_Muse_Meta/YYYY-MM-DD_muse_meta.json`
  - `Alpha Radar/03_Podcast/YYYY-MM-DD_podcast_<show>.json`
  - `Alpha Radar/04_YouTube/YYYY-MM-DD_youtube_<channel>.json`
  - `Alpha Radar/05_Vocus/YYYY-MM-DD_vocus_<author>.json`（強制 `access_level: "summary_only"`）
  - `Alpha Radar/06_Substack/YYYY-MM-DD_substack_<author>.json`（強制 `access_level: "summary_only"`）
  - `Alpha Radar/07_GPT_Research/YYYY-MM-DD_gpt_research.json`
  - `Alpha Radar/08_Gemini_Research/YYYY-MM-DD_gemini_research.json`

> **合規紅線**：付費訂閱全文、原圖截圖、付費圖表與個人私密筆記一律只存於 Drive `13_Private_Raw_NoSync/`，**絕不可放入 `inbox/incoming/` 或任何公開子資料夾**。

### Step 2：執行統一更新入口（單一指令完成全部確定性工作）
```bash
# 基本執行（自動同步 YouTube @Gooaye & @unclestock RSS + 讀取 inbox/incoming/ + 同步最新 Market Radar & RS Scanner）
python3 scripts/update_alpha_radar.py

# 若環境已登入 gdrive CLI，自動同步 Drive 公開安全資料夾
python3 scripts/update_alpha_radar.py --sync-drive

# 若需針對新入選且缺少 1H K 線的候選標的即時補抓 1H 行情
python3 scripts/update_alpha_radar.py --sync-drive --backfill-1h

# 若離線測試不想呼叫 YouTube RSS
python3 scripts/update_alpha_radar.py --skip-youtube
```

> **YouTube 自動事件驅動同步**：[`config/youtube_channels.json`](../config/youtube_channels.json) 已註冊 `@Gooaye`（股癌）與 `@unclestock`（韭菜畢業班-叔叔），每次執行都會自動偵測新集數並輸出至 `inbox/incoming/YYYY-MM-DD_youtube_*.json`，已存在集數絕不覆寫（方便 Muse 後續補入語音重點與時間戳記）。未來新增 YouTube 頻道只需在 `config/youtube_channels.json` 加一筆即可。

此指令會自動完成：
1. 驗證每筆 JSON 符合 `schema/intelligence.schema.json` / `ai_research.schema.json`
2. 跨來源去重與事件聚類（10 個帳號轉貼同一研究會自動合併為 1 個事件）
3. 增量更新 SQLite（保留最早 `first_seen_at` 與不可覆寫的 `first_discovery_records`）
4. 全市場計算台美股 2,500+ 檔 `Trend Quality Score`（獨立於 RS）並匯入 RS Scanner 事件
5. 產生 `site/data/*.json` 與候選標的 K 線快取
6. 執行**發布前隱私與付費內容防洩漏閘門**（若偵測到洩漏會直接中止）

### Step 3：執行自動化驗證與發布
```bash
python3 -m unittest discover -s scripts/tests -v
git add site/data inbox/incoming
git commit -m "chore(data): daily Alpha Radar update $(date +%F)"
git push origin main
```
推送後 GitHub Actions (`deploy-pages.yml`) 會於約 30–60 秒內自動更新 `https://wyverner2005.github.io/alpha-radar/`。

---

## 二、快速手動匯入單筆筆記／網址指令

若僅有一則臨時觀察、Podcast 筆記或網址想匯入，不必手寫整段 JSON，可直接執行：
```bash
python3 scripts/ingest_manual.py \
  --title "資安族群法說會重點觀察" \
  --summary "客戶續約率維持高檔，留意下月營收與 1H 回踩 SMA30 表現" \
  --platform Podcast \
  --account "股癌" \
  --type podcast_episode \
  --url "https://..." \
  --market TW \
  --symbol 7765 \
  --company "中華資安" \
  --themes "資安" \
  --access public
```

---

## 三、單一 AI 缺漏時的降級機制

- 若今日 Grok、GPT 或 Gemini 任一來源未產出 JSON：**不需等待，直接執行 `python3 scripts/update_alpha_radar.py`**。
- 系統會自動保留其他正常來源的資料，並在首頁底部「跨 AI 情報來源即時健康狀態」標示橘點（待更新）與最後成功更新時間，絕不中斷整體運作。

---

## 四、錯誤恢復流程（Troubleshooting）

| 錯誤訊息 | 原因 | 解決方式 |
| :--- | :--- | :--- |
| `PRE-PUBLISH PRIVACY/PAYWALL GATE BLOCKED PUBLISH` | 偵測到 `private_only`、禁止欄位（如 `raw_full_text`）、API Key 或超長付費摘要 | 依錯誤行號檢查對應 `inbox/incoming/*.json`，移至 `13_Private_Raw_NoSync/` 或改寫為 ≤900 字合規摘要後重跑 |
| `validation_warnings` 出現欄位錯誤 | JSON 缺少必填欄位或 Vocus/Substack 誤標為 `public` | 將 `access_level` 改為 `summary_only`，補齊 `schema/intelligence.schema.json` 必填欄位 |
| Market Radar 網路抓取逾時 | GitHub Pages 暫時連線波動 | 重試一次 `python3 scripts/update_alpha_radar.py`；若本機旁有 `../market-radar/site/data/` 會自動優先讀取本機快取 |
| 網站仍顯示舊資料 | 瀏覽器快取或 Actions 尚未部署完成 | 檢查 GitHub Actions `Deploy Alpha Radar` 是否亮綠燈，並強制重新整理（Ctrl+Shift+R） |

---

## 五、節省 Muse 每日 Token 消耗原則

1. **只分析「新增」素材**：比對 `site/data/sources.json` 已收錄的 `source_url` 或集數，絕不重讀歷史文章。
2. **量化數據交給程式**：不要請 LLM 手算 RS、均線、突兀量或板塊排名——全部由 `update_alpha_radar.py` 確定性計算。
3. **先篩候選再深研**：僅針對「情報提及」或「Trend Quality Score ≥ 70」的候選標的做深度研究摘要。

---

## 六、Alpha Radar V2 晚報（21:00 TST）編輯與追蹤操作

1. **新版每日 21:00 完整指令**：見 [`docs/prompt_muse_v2_2100.md`](./prompt_muse_v2_2100.md)。
2. **選題與文字覆寫（選填）**：若想覆寫當日 V2 標題、精選故事或精讀圖解，只需將 JSON 存於 `inbox/incoming/YYYY-MM-DD_editorial_v2.json`；未提供時由 `scripts/brief_v2_builder.py` 自動依當日真實收件資料生成。
3. **跨日研究假設追蹤**：在 [`config/research_hypotheses.json`](../config/research_hypotheses.json) 新增或更新假設；所有 K 線多頭排列、突兀量與法人買賣超條件皆由 Python 每日自動計算並寫入 SQLite `research_hypotheses`。
4. **正式版與歸檔備份網址**：
   - V2 正式版（主網址）：`https://wyverner2005.github.io/alpha-radar/`（`/v2/` 自動導轉回主網址）
   - V1.2 歸檔備份：`https://wyverner2005.github.io/alpha-radar/v1/`
   - 兩者共用 `site/data/`，每日更新只需維護資料 JSON，無需修改前端模板。

