<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow 圖示" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>跨 Agent 工作流編排與同來源跨會話通訊控制台 — 全面連接 Antigravity (AGY)、OpenAI Codex 與 Claude Desktop</strong>
  </p>
  <p>
    徹底打通 <strong>Antigravity (AGY) 跨會話互傳訊息</strong>、多 Agent 有狀態 DAG 工作流協調，以及 <strong>Codex / Claude Desktop</strong> 雙向任務派發與即時審查 — 基於 MCP Apps（<code>SEP-1865</code>）、Claude Desktop 單鍵安裝套件（<code>.mcpb</code>）與 Antigravity 生命週期 Hook。
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI 狀態" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="最新版本" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT 授權" /></a>
    <img src="https://img.shields.io/badge/MCP_Apps-SEP--1865-2563EB" alt="MCP Apps" />
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="支援平台" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="四語系介面" />
  </p>

  <p>
    <a href="./README.md">English</a> · <strong>繁體中文</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.ja.md">日本語</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#介面預覽截圖">預覽截圖</a> ·
    <a href="#antigravity-agy-跨會話互傳訊息實戰">AGY 跨會話</a> ·
    <a href="#跨-agent-工作流程與任務協調">跨 Agent 工作流</a> ·
    <a href="#快速安裝各平台外掛">快速安裝</a> ·
    <a href="#mcp-工具總覽">MCP 工具</a> ·
    <a href="#自動化打包與-release-ci-釋出流程">Release CI</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App 控制台 — 開發／審查／測試角色頻道與模型 Effort 控制" width="100%" />
</p>

---

## 為什麼需要 Hoshi Flow？

開發者常同時使用 **Antigravity (AGY / Gemini)**、**OpenAI Codex** 與 **Claude Desktop** 協作開發，但各個 AI 工具與不同對話視窗預設彼此隔離：Antigravity 無法直接從對話 A 傳訊給對話 B，Claude Desktop 產出的架構審查無法直接同步給 Codex 開發會話，多階段任務也缺乏相依性與自動回報機制。

**Hoshi Flow** 以本機迴路保護的 **同儕通訊匯流排（Peer Bus）＋ 有狀態工作流引擎（DAG Workflows）＋ 互動式 MCP App 控制台** 補齊這塊拼圖：

| 核心痛點 | 原生隔離對話 | 使用 Hoshi Flow |
|---|---|---|
| **Antigravity (AGY) 跨會話通訊** | 同來源的兩個 AGY 對話無法直接互傳訊息、同步進度或派發子任務。 | 原生 **`AGY ↔ AGY`** 跨會話傳訊（`send_peer_message`），搭配 **生命週期 Hook 自動注入**（`SessionStart` / `PreInvocation` / `Stop`）。 |
| **跨 Agent／跨工具任務協調** | 在 Antigravity、Codex Desktop、Claude Desktop 之間反覆手動複製貼上。 | 統一 **同儕匯流排**（`agy:<id>`、`codex:<id>`、`dev`/`review`/`test`、`claude:desktop`、`workflow:<wfId>`、`broadcast`）。 |
| **多階段 DAG 工作流與進度同步** | 缺乏上下游相依控制，完成開發後需手動整理檔案清單給審查與測試。 | 內建 `feature_dev`、`bugfix`、`parallel_review` 等範本，自動驗證 `depends_on`、打包上游摘要與檔案，完成時自動解鎖並通知下游負責人。 |
| **角色隔離與獨立審查** | 實作與審查混在同一個上下文，容易產生盲點或誤改檔案。 | 獨立 **開發（`dev`）**、**審查（`review`，預設 `read-only` / `xhigh`）**、**測試（`test`）** 頻道，支援每模型預設與單次覆寫 reasoning effort。 |
| **Claude Desktop 深度整合** | 需手動修改 JSON 設定，且無法與 AGY／Codex 共享進度與控制台。 | 提供 **單鍵安裝 `.mcpb` 封裝**，於 Claude Desktop 內直接渲染四語系 **Hoshi Flow MCP App 互動面板**，並支援離線降級共用佇列。 |

---

## 介面預覽截圖

| 有狀態多 Agent 工作流管線（DAG Workflows） | 同儕通訊匯流排（AGY ↔ AGY · Codex · Claude Desktop） |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow 多 Agent 工作流控制台 — 追蹤任務進度、相依關係與一鍵派發" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow 同儕匯流排 — 跨會話傳訊、已讀追蹤與一鍵送入目前對話" width="100%" /> |
| *檢視階段相依性（`depends_on`）、總進度條、一鍵派發給 Codex／AGY／Claude 與工作流廣播同步。* | *隨時向任意 `agy:<id>`、`codex:<id>`、`claude:desktop` 或 `workflow:<id>` 傳訊，並支援一鍵送入目前對話或回覆。* |

| Antigravity (AGY) 跨會話中樞（淺色主題＋繁體中文） | 四語系切換、三平台生態狀態與 Effort 預設配置 |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY 對話分頁 — 未讀同儕標記、行內 AGY 跨會話傳訊與一鍵交接" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow 設定頁 — 繁中／簡中／英／日切換、AGY／Codex／Claude 連線狀態與模型 Effort 預設" width="100%" /> |
| *瀏覽本機 AGY 對話 ID、檢視未讀同儕數、展開行內同儕傳訊框直接通知另一個 AGY 對話。* | *支援繁體中文／简体中文／English／日本語持久化切換，集中管理三平台連線狀態與各模型預設 Effort。* |

---

## Antigravity (AGY) 跨會話互傳訊息實戰

Antigravity 本身不允許不同對話視窗直接互傳訊息。安裝 Hoshi Flow 後，你可以同時開啟多個分工明確的 AGY 對話（例如「架構與後端主控對話」與「前端 UI 實作對話」），直接互傳規格、進度與子任務，並由生命週期 Hook 自動投遞：

```mermaid
sequenceDiagram
  autonumber
  participant A as AGY 對話 A (agy:20b00001)
  participant HF as Hoshi Flow MCP Server
  participant ST as 共用狀態 (~/.hoshi-flow/state.json)
  participant HK as AGY 生命週期 Hook (hooks.json)
  participant B as AGY 對話 B (agy:20b00002)

  A->>HF: send_peer_message(from="agy:20b00001", to="agy:20b00002", kind="task", ...)
  HF->>ST: 寫入同儕訊息 #19（status: queued）並註冊雙邊位址
  Note over B,HK: 對話 B 下一次 PreInvocation（或高優先任務觸發受保護 Stop）
  HK->>ST: 無鎖唯讀快篩 → 原子領取（delivered_hook）
  HK-->>B: 自動注入 systemMessage ＋ 介面 inline user_markdown 提示（僅投遞一次）
  B->>HF: send_peer_message(from="agy:20b00002", to="agy:20b00001", kind="reply", ...)
  HF->>ST: 寫入回覆 #20 → 喚醒等待者或自動注入回對話 A
```

### 自動投遞生命週期 Hook 機制

外掛內建 `hooks.json` 與 `dist/hoshi-flow-hook.mjs`：

1. **`SessionStart`**：新對話啟動時自動註冊自身標準位址（`agy:<conversationId>`），告知模型如何識別自己，並立即注入任何已排隊的同儕訊息。
2. **`PreInvocation`**：每次呼叫模型前以極速唯讀快篩檢查佇列；僅在有新訊息時原子領取並注入完整上下文（發送者、工作流／任務 ID、相關檔案與回覆指令），保證**不重複投遞、不拖慢一般回合**。
3. **`Stop`（嚴格防迴圈守衛）**：僅在 `!continuationActive && terminationReason === "NO_TOOL_CALL"` 且收到高優先／`task`／`blocker` 直傳訊息時自動續跑一次；使用者取消（`USER_CANCELED`）或發生錯誤時絕不干預。

### 實戰呼叫範例（AGY 對話 A → AGY 對話 B）

```json
{
  "tool": "send_peer_message",
  "arguments": {
    "from_session": "agy:20b00001-0000-4000-8000-000000000001",
    "to": "agy:20b00002-0000-4000-8000-000000000002",
    "kind": "task",
    "priority": "high",
    "title": "串接已定稿的 PKCE Token 端點至 /auth/callback",
    "message": "Codex 開發會話已完成後端 PKCE 驗證與 Refresh Token 輪替，請依據附檔規格更新前端登入回呼並在測試通過後回覆。",
    "files": ["src/auth/pkce.ts", "openapi/auth.yaml"]
  }
}
```

---

## 跨 Agent 工作流程與任務協調

Hoshi Flow 將 **Antigravity (AGY)**、**OpenAI Codex** 與 **Claude Desktop** 納入同一條同儕匯流排與 DAG 工作流引擎：

```mermaid
flowchart LR
  subgraph AGY["Antigravity (AGY / Gemini)"]
    AGY1["AGY 對話 A<br/>(主控規劃)"]
    AGY2["AGY 對話 B<br/>(同來源協作)"]
  end

  subgraph CLAUDE["Claude Desktop"]
    CD["Claude Desktop<br/>(claude:desktop ＋ 內嵌 MCP App UI)"]
  end

  subgraph HUB["Hoshi Flow 本機中樞 (~/.hoshi-flow)"]
    BUS["同儕匯流排 ＋ DAG 工作流引擎<br/>Loopback HTTP MCP (Bearer 驗證)"]
  end

  subgraph CODEX["OpenAI Codex App Server"]
    DEV["開發頻道 dev<br/>(workspace-write)"]
    REV["審查頻道 review<br/>(read-only · xhigh)"]
    TST["測試頻道 test<br/>(workspace-write)"]
  end

  AGY1 <-->|"stdio MCP ＋ Hooks"| HUB
  AGY2 <-->|"生命週期 Hooks"| HUB
  CD <-->|"MCPB (.mcpb) ＋ MCP App UI"| HUB
  HUB <-->|"App Server JSON-RPC ＋ dynamicTools"| DEV
  HUB <-->|"review/start ＋ dynamicTools"| REV
  HUB <-->|"turn/start ＋ turn/steer"| TST
```

### 同儕位址速查表

| 目標位址（`to`） | 目標對象 | 投遞行為 |
|---|---|---|
| `agy:<UUID 或前綴>` | 既有 Antigravity 對話 | 寫入佇列 → 由生命週期 Hook 自動注入對方對話 |
| `codex:<UUID 或前綴>` | 既有 Codex 會話 | 即時啟動回合，若回合進行中自動 `turn/steer` 引導 |
| `dev` / `review` / `test` | Codex 角色工作流頻道 | 自動路由至已綁定角色會話，或依角色預設模型／Effort／沙盒建立新會話 |
| `claude:desktop` / `claude:<id>` | Claude Desktop 會話 | 寫入同儕匯流排 → 透過 `get_peer_messages` 長輪詢或內嵌 MCP App 即時檢視 |
| `workflow:<wfId>` | 指定工作流頻道 | 同步給該工作流所有參與會話並顯示於工作流面板 |
| `broadcast` | 全體活躍同儕 | 廣播給所有會話，並為每位收件者獨立追蹤已讀狀態 |
| `new:codex` / `new:agy` | 建立全新會話 | 立即開啟新 Codex 會話（或回傳 `launchPayload` 供開啟新 AGY 對話） |

---

## 快速安裝各平台外掛

所有預先建置與驗證雜湊值的跨平台外掛套件皆自動發佈於 [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases)：

### 1. Claude Desktop（單鍵安裝 `.mcpb`）

1. 從 [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases) 下載 **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`**。
2. 雙擊 `.mcpb` 檔案（或於 **Claude Desktop → Settings → Extensions** 匯入）即可一鍵完成安裝。
3. 可選填自訂 **Claude Peer ID**（預設 `claude:desktop`），**Shared Data Directory** 留空即自動與 Antigravity／Codex 共用 `~/.hoshi-flow`。
4. 直接向 Claude 說「開啟 Hoshi Flow 控制面板」（`open_bridge_panel`），即可在 Claude Desktop 內直接操作四語系互動控制台！

### 2. Antigravity (AGY)

1. 下載 **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`**。
2. 解壓其中的 `hoshi-flow/` 資料夾至 `~/.gemini/config/plugins/hoshi-flow/`（內含 `mcp_config.json`、`hooks.json`、`dist/hoshi-flow-hook.mjs` 與 `ui/app.html`）。
3. 於 Antigravity Plugins Manager 啟用 **Hoshi Flow**。

### 3. OpenAI Codex (Desktop / CLI)

1. 下載 **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** 並解壓。
2. 執行內附跨平台安裝腳本：
   ```bash
   node install-codex-plugin.mjs
   ```

### 4. 從原始碼建置並一鍵安裝全部三平台（`hoshi-build` / `npm`）

需要 **Node.js 22+**：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

hoshi setup                    # 安裝相依套件（npm ci）
hoshi test                     # 完整檢查、建置與測試（typecheck / build / test）
hoshi run install-plugins      # 同步安裝 Antigravity、Codex 與 Claude Desktop 外掛
hoshi run package-plugins      # 打包 release/*.zip、release/*.mcpb 與 SHA256SUMS.txt
hoshi run smoke                # 執行實機 Codex App Server 端對端連通性驗證
```

---

## MCP 工具總覽

Effort 解析順序：**本次 `effort`** → **模型預設（`configure_model_defaults`）** → **角色預設** → **內建預設**；全面支援模型簡寫（如 `6astra` → `gpt-6-astra`、`6.2astra` → `gpt-6.2-astra`、`6.2sol` → `gpt-6.2-sol`）。

| 功能分類 | 工具清單 | AGY | Claude Desktop | Codex |
|---|---|:---:|:---:|:---:|
| **同儕通訊匯流排** | `send_peer_message`, `get_peer_messages` | Eager | 支援（即時＋離線） | 支援（即時＋離線） |
| **有狀態 DAG 工作流** | `create_workflow`, `get_workflow`, `update_workflow_task`, `dispatch_workflow_task` | 支援 | 支援（即時＋離線） | 支援（即時＋離線） |
| **互動 MCP App 控制台** | `open_bridge_panel`, `app_get_dashboard_state`, `app_get_session_transcript`, `app_set_ui_preferences` | 側邊欄＋全頁 | 對話內嵌面板 | — |
| **Codex 角色派發與引導** | `list_sessions`, `send_message`, `get_reply`, `interrupt_session`, `bind_role_session` | 支援 | 支援（轉送中樞） | `list_bridge_sessions` |
| **跨會話上下文與交接** | `list_agy_conversations`, `get_session_context`, `handoff_session` | 支援 | 支援（含本機 AGY） | 支援（含本機 AGY） |
| **封存與 Effort 配置** | `archive_session`, `unarchive_session`, `configure_model_defaults`, `respond_codex_request` | 支援 | 支援 | 封存／取消封存 |

---

## 自動化打包與 Release CI 釋出流程

- **持續整合（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）**：每次推送 `main` 或建立 PR 時，於 `ubuntu-latest` 與 `windows-latest`（Node 22）自動執行 `typecheck`、`build`、`test`、外掛打包與 `SHA256SUMS.txt` 校驗。
- **自動發佈釋出（[`.github/workflows/release.yml`](./.github/workflows/release.yml)）**：推送版號標籤（如 `git tag v0.4.0 && git push origin v0.4.0`）或手動觸發 `workflow_dispatch` 後，自動核對 `package.json` 版本、建置測試並產出以下 GitHub Release 資產：
  - `hoshi-flow-v<ver>-claude-desktop.mcpb`（Claude Desktop 單鍵安裝套件）
  - `hoshi-flow-v<ver>-antigravity-plugin.zip`（Antigravity 外掛含自動投遞 Hooks）
  - `hoshi-flow-v<ver>-codex-plugin.zip`（Codex 本地市集外掛含安裝輔助腳本）
  - `SHA256SUMS.txt`

---

## 安全性與隱私設計

- **嚴格 Loopback 綁定**：反向 HTTP MCP 強制限定 `127.0.0.1` / `::1` / `localhost`，啟動隨機產生 48-hex Bearer token 並以常數時間驗證，`runtime.json` 權限鎖定 `0600`。
- **零憑證落盤**：Antigravity Hook 僅讀寫本機共用 `~/.hoshi-flow/state.json`，不儲存任何 CSRF token，異常時自動安全降級為 `{}`。
- **嚴格 CSP 自包含 UI**：所有前端 JS、CSS 與內聯 SVG 圖示皆單檔自包含，零外部網路請求。

## 授權條款

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
