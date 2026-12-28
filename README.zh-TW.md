<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow 圖示" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>用自然語言直接說，就能讓 Antigravity (AGY)、OpenAI Codex 與 Claude Desktop 自動協作</strong>
  </p>
  <p>
    打通 <strong>Antigravity (AGY) 跨會話</strong>、<strong>OpenAI Codex</strong> 與 <strong>Claude Desktop</strong> — 不用複製貼上、不用背工具名、不用寫 JSON 協議，直接用說的就能互傳進度、交接任務、自動喚醒對方會話。
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI 狀態" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="最新版本" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT 授權" /></a>
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="支援平台" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="四語系介面" />
  </p>

  <p>
    <a href="./README.md">English</a> · <strong>繁體中文</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.ja.md">日本語</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#使用方式直接用說的就好">使用方式</a> ·
    <a href="#實戰例子指定特定會話協作先問會話-id再到另一邊指定">指定會話範例</a> ·
    <a href="#介面預覽截圖">預覽截圖</a> ·
    <a href="#快速安裝各平台外掛">快速安裝</a> ·
    <a href="#進階細節與參考資料">參考資料</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App 控制台 — 開發／審查／測試角色頻道與模型 Effort 控制" width="100%" />
</p>

---

## 使用方式：直接用說的就好

你**不需要**寫任何 JSON、不用記工具名稱、也不用管底層協議。裝好外掛後，在 **AGY**、**Codex** 或 **Claude Desktop** 裡直接用平常的文字告訴它要跟哪一邊協作，AI 會自己處理剩下的事。

### 日常一句話就能做到的事

| 你目前在哪裡 | 直接這樣說就好 | 系統會自動完成什麼 |
|---|---|---|
| **在 AGY 裡** | 「叫 Codex 幫我實作這個 OAuth 回呼，寫完再開一個獨立的 review 會話幫我審查。」 | 自動派給 Codex 開發會話實作，完成後交給獨立的唯讀審查會話檢查。 |
| **在 Codex 裡** | 「把這次修復重點和改動的檔案傳給 AGY 那邊，請它接著補齊前端。」 | 自動投遞給 AGY，並**立即自動喚醒閒置中的 AGY 對話**繼續處理。 |
| **在 AGY 對話 A** | 「通知負責前端的那個 AGY 對話，API 欄位已經定稿，請它更新畫面。」 | 直接傳訊給同來源的另一個 AGY 對話並自動喚醒它。 |
| **在 Claude Desktop** | 「把這份架構評估同步給 Codex 開發會話，順便通知 AGY 主控。」 | 一句話同時同步給 Codex 與 AGY，完全不用手動複製貼上。 |
| **任一平台** | 「幫我開一個新的 AGY 對話寫文件」／「打開 Hoshi Flow 控制面板」 | 自動建立並啟動新對話，或展開四語系視覺化控制台。 |

要指定模型或推理強度也一樣用說的就好，例如：「請 Codex `review` 用 `6.2astra xhigh` 幫我檢查這批改動。」

---

### 實戰例子：指定特定會話協作（先問會話 ID，再到另一邊指定）

如果你同時開了很多對話視窗，想讓另一邊精準連到**某一個特定會話**，只要兩步、全程用說的：

#### 第 1 步：在你想被連上的那一邊，直接問它的會話 ID

例如在 **Antigravity (AGY)** 裡（在 **Codex** 裡也完全一樣）：

> **你：** 這個對話的會話 ID 是什麼？
>
> **AGY：** 這個對話的會話 ID 是 `agy:697f3a83`（完整：`agy:697f3a83-154d-4859-806b-5c32d702c962`）。

*（在 Codex 裡問「這個會話 ID 是多少？」會得到類似 `codex:01a2703a`；你也可以直接在另一邊說「幫我列出目前的 AGY／Codex 會話」，讓它自己查。）*

#### 第 2 步：切到另一邊，帶著這個會話 ID 直接交代任務

切到 **Codex**（或 **Claude Desktop**、另一個 **AGY** 對話），直接說：

> **你（在 Codex 裡）：** 把剛剛的修復摘要和改動檔案傳給 AGY 會話 `697f3a83`，請它幫我補齊前端驗證測試。

Hoshi Flow 會把訊息精準送到 `agy:697f3a83`，並且**自動喚醒閒置中的 AGY 對話**直接接手工作，你完全不用切回去手動觸發。

反過來也是一樣簡單：

> **你（在 AGY 裡）：** 接續 Codex 會話 `01a2703a` 的進度把剩下的單元測試補完，做完再請 `review` 審查 diff。

---

## 介面預覽截圖

| 多 Agent 工作流看板 | 同儕通訊匯流排（AGY ↔ AGY · Codex · Claude） |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow 多 Agent 工作流控制台" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow 同儕匯流排" width="100%" /> |
| *追蹤多階段任務（規劃 → 開發 → 審查 → 測試），完成後自動喚醒下一關。* | *集中檢視三平台之間的傳訊紀錄，一鍵送入目前對話或回覆。* |

| Antigravity (AGY) 跨會話總覽 | 四語系介面與三平台連線狀態 |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY 對話分頁" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow 設定頁" width="100%" /> |
| *一覽所有本機 AGY 對話 ID、未讀數，可直接發訊或交接。* | *支援繁中／簡中／English／日本語，管理各平台連線與預設 Effort。* |

---

## 快速安裝各平台外掛

預先建置並附帶 SHA-256 校驗的跨平台安裝包皆發佈於 [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases)：

### 1. Antigravity (AGY)

1. 下載 **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`**。
2. 解壓其中的 `hoshi-flow/` 資料夾至 `~/.gemini/config/plugins/hoshi-flow/`。
3. 於 Antigravity Plugins Manager 啟用 **Hoshi Flow**。
   - 內建 MCP 控制台、生命週期 Hook，以及 **`hoshi-flow/peer-bus` Sidecar**（自動喚醒閒置 AGY 對話與建立新 AGY 對話）。

### 2. OpenAI Codex (Desktop / CLI)

1. 下載 **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** 並解壓。
2. 執行安裝腳本：
   ```bash
   node install-codex-plugin.mjs
   ```
   自動註冊 `hoshi-flow@hoshimoe-local`，支援即時中樞轉發與離線直連喚醒 AGY。

### 3. Claude Desktop（單鍵安裝 `.mcpb`）

1. 下載 **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`**。
2. 雙擊 `.mcpb` 檔案（或於 **Claude Desktop → Settings → Extensions** 匯入）即可一鍵安裝。
3. 隨時向 Claude 說「打開 Hoshi Flow 控制面板」，即可在對話內直接操作四語系面板。

### 4. 從原始碼一鍵建置與安裝全部三平台

需要 **Node.js 22+**：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

npm ci && npm run typecheck && npm run build && npm test
npm run install:plugins
```

*（若有安裝 `hoshi-build`，也可直接執行 `hoshi setup && hoshi test && hoshi run install-plugins`。）*

### Codex 換帳與外掛更新

AGY 橋接服務閒置時每 5 秒檢查一次 `CODEX_HOME/auth.json` 的檔案資訊，派工前也會檢查。檔案變更時自動重建 Codex 子程序，不讀取權杖。若有工作執行中，請在結束後重派。僅使用系統鑰匙圈時需要手動重啟。AGY 開啟時可執行 `npm run restart:agy` 單獨重啟此 MCP 服務並核對新程序與版本，執行中的工作可能中斷。

執行 `npm run restart:agy -- --auto-update` 可啟用自動更新。AGY 橋接服務啟動後及每 6 小時會查詢 GitHub 最新穩定版，核對 GitHub 提供的 SHA-256 後更新本機既有的 AGY、Codex 和 Claude 執行檔。AGY 會重載橋接服務，其他程序下次啟動時生效。移除 `~/.hoshi-flow/auto-update.enabled` 即可停用。

更新器只對 GitHub 下載套用 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`。

---

## 開箱即用的核心能力

- **三平台自由互通與全自動喚醒**：`AGY ↔ Codex ↔ Claude Desktop / Code`，以及同來源的 `AGY ↔ AGY`、`Codex ↔ Codex`、`Claude ↔ Claude`，全程自然語言驅動；**三平台皆支援自動喚醒閒置會話與新建會話**（AGY 透過內建 Sidecar／`agentapi`、Claude 透過活躍等待者或本機／Claude Desktop 內建 Claude Code CLI 與生命週期 Hook、Codex 透過 App Server 線上與離線直連）。
- **獨立角色分工（開發／審查／測試）**：實作（`workspace-write`）與審查（`read-only`，預設 `gpt-6.2-astra / xhigh`）各自獨立上下文，避免盲點與誤改。
- **多階段工作流自動接力**：支援 `feature_dev`、`bugfix`、`parallel_review` 等流程，上一階段完成自動整理修改檔案與摘要並通知下一階段。
- **本機四語系互動控制台**：內嵌於 Antigravity 與 Claude Desktop，支援繁體中文／简体中文／English／日本語，零外部網路請求。

---

## 進階細節與參考資料

<details>
<summary><strong>會話位址格式、角色預設與 MCP 工具總覽</strong></summary>

平時直接用自然語言說即可，AI 會自動對應以下位址與工具：

| 目標位址 | 對象 | 投遞行為 |
|---|---|---|
| `agy:<UUID 或前綴>` | 既有 AGY 對話 | 透過內建 `peer-bus` Sidecar／`agentapi` 立即自動喚醒閒置對話；未啟用 Sidecar 時由生命週期 Hook 自動注入。 |
| `codex:<UUID 或前綴>` | 既有 Codex 會話 | 即時啟動新回合；若正在執行則自動 `turn/steer` 中途引導。 |
| `dev` / `review` / `test` | Codex 角色頻道 | 路由至已綁定的角色會話，或依預設模型／沙盒建立新會話。 |
| `claude:desktop` / `claude:<id>` | Claude Desktop / Code | 若 Claude 正在長輪詢則立即送達，否則自動喚醒本機／Claude Desktop 內建 Claude Code CLI（`--session-id` / `--resume`）執行並自動回傳回覆給發送方；另附 Claude Code 生命週期 Hook 備援。 |
| `new:agy` / `new:codex` / `new:claude` | 建立全新會話 | 自動開啟並啟動新的 AGY 對話、Codex 會話或 Claude 會話。 |
| `workflow:<wfId>` / `broadcast` | 工作流／全體廣播 | 同步給工作流參與者或全體活躍會話。 |

**Codex 角色預設值**（Effort 優先序：本次指定 → 模型預設 → 角色預設 → 內建預設；支援 `6astra`、`6.2astra`、`6.2sol` 簡寫）：

| 角色 | 預設模型 | 預設 Effort | 沙盒權限 |
|---|---|---|---|
| `dev` | `gpt-6.2-sol` | `high` | `workspace-write` |
| `review` | `gpt-6.2-astra` | `xhigh` | `read-only` |
| `test` | `gpt-6.2-sol` | `high` | `workspace-write` |

**MCP 工具清單**：
- 同儕通訊：`send_peer_message`、`get_peer_messages`
- 工作流：`create_workflow`、`get_workflow`、`dispatch_workflow_task`、`update_workflow_task`
- 會話與交接：`list_sessions`、`send_message`、`get_reply`、`interrupt_session`、`bind_role_session`、`list_agy_conversations`、`list_claude_sessions`、`get_session_context`、`handoff_session`、`archive_session`、`unarchive_session`、`configure_model_defaults`、`respond_codex_request`
- 控制台：`open_bridge_panel`

</details>

<details>
<summary><strong>自動喚醒機制、安全性設計與 Release CI</strong></summary>

- **AGY 自動喚醒（`hoshi-flow/peer-bus` Sidecar）**：Antigravity 會自動啟動外掛內建的 Sidecar，維護本機 `0600` 權限的 `~/.hoshi-flow/agy-ls.json`，透過僅限本機迴路且含 Bearer 驗證的 `/wake` 與 `/create` 端點呼叫 `agentapi` / `ConversationService`。若在未啟用 Sidecar 的純 CLI 環境使用，可在 Antigravity Shell 執行一次 `node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env` 同步連線。
- **安全性與隱私**：
  - 本機迴路限定（`127.0.0.1` / `::1` / `localhost`），每次啟動隨機產生 48-hex Bearer token 並以常數時間比對，`runtime.json` 與 `agy-ls.json` 權限均鎖定 `0600`。
  - 權杖絕不寫入 `state.json`、面板快照或 Hook 輸出。
  - 自包含 UI（`default-src 'none'`），零外部網路請求。
- **CI 與自動發版**：
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) 於 `ubuntu-latest` 與 `windows-latest`（Node 22）自動執行 `typecheck`、`build`、`test` 與打包校驗。
  - [`.github/workflows/release.yml`](./.github/workflows/release.yml) 推送版號標籤（如 `git tag v0.5.1 && git push origin v0.5.1`）即自動建置全部 7 份產物（含 `hoshi-flow-sidecar.mjs` 與 `hoshi-flow-claude-hook.mjs`）並發佈 `.zip`、`.mcpb` 與 `SHA256SUMS.txt`。

</details>

---

## 授權條款

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
