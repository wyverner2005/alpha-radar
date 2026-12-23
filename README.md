# Alpha Radar｜市場情報雷達

個人跨市場情報研究與早期交易機會發掘系統，與 [Market Radar](https://wyverner2005.github.io/market-radar/) 及 [RS Scanner](https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html) 獨立運作並雙向串聯。

- **線上網站**：https://wyverner2005.github.io/alpha-radar/
- **生態系兄弟站**：
  - [Market Radar｜台美股板塊輪動與量化數據](https://wyverner2005.github.io/market-radar/)
  - [RS Scanner｜雙週期技術結構與突兀量掃描](https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html)

## 核心特色

1. **Data-Driven Architecture**：固定 HTML/CSS/JS 模板，所有每日內容由 `python3 scripts/update_alpha_radar.py` 增量生成至 `site/data/*.json`。
2. **六大研究分頁**：`01 市場五分鐘`、`02 機會圖牆`、`03 市場敘事`、`04 AI 研究`、`05 情報來源`、`06 歷史追蹤`。
3. **RS Scanner 等級雙週期 K 線引擎**：深色 (`#292c35`)／米黃色 (`#FAF0E1`) K 線、SMA30/45/60、嚴格 `本根量 ÷ 前一根量` 突兀量（2.5x/5x）、成交額金色標籤、Crypto (4H+30M Binance) 與台美股 (1D+1H Cache → Market Radar → Proxy)。
4. **獨立 Trend Quality Score (0–100)**：不限於 RS ≥ 90，全市場掃描台美股 2,500+ 檔尋找如 `7765` 中華資安般的階梯式等距均線結構。
5. **不可回溯歷史驗證**：SQLite 凍結首次發現時間，Walk-Forward 真實行情計算 1/3/5/10/20 日報酬、MFE/MAE 並保留結構破壞案例防倖存者偏誤。
6. **隱私與訂閱合規閘門**：發布前自動攔截 `private_only`、付費原文、截圖與金鑰。

## 快速執行

```bash
# 每日整合更新（讀取 inbox/incoming/ + 同步 Market Radar & RS Scanner）
python3 scripts/update_alpha_radar.py

# 含展示測試樣本（首次初始化或介面驗證）
python3 scripts/update_alpha_radar.py --include-demo

# 執行自動化驗證測試
python3 -m unittest discover -s scripts/tests -v
```

## 專案文件

- [系統架構與資料庫規格](docs/ARCHITECTURE.md)
- [Muse 每日維護手冊](docs/MUSE_RUNBOOK.md)
- [四份跨 AI 標準指令（GPT / Muse / Grok / Gemini）](docs/AI_PROMPTS.md)
  - [GPT (Astra) 獨立指令](docs/prompt_gpt.md)
  - [Muse 獨立指令](docs/prompt_muse.md)
  - [Grok 獨立指令](docs/prompt_grok.md)
  - [Gemini (G) 獨立指令](docs/prompt_gemini.md)
