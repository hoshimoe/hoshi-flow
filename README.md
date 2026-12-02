# Hoshi Flow

**Cross-Agent Workflow Orchestration & Bidirectional MCP App Console**  
跨 Agent 任務派發、交接與雙向互動工作流工具（目前支援 **Antigravity (AGY / Gemini) ↔ OpenAI Codex**，下一步擴展 **Claude Code**）。

## 核心特性

- **三類獨立角色工作流頻道**：開發（`dev`）、審查（`review`，預設 `read-only`）、測試（`test`），支援進行中回合自動 `turn/steer` 引導與即時中斷。
- **真正雙向通訊**：
  - 主控端透過 MCP（stdio）與 Codex App Server 雙向互動，支援 `dynamicTools` 回呼、指令／改檔審批與 `requestUserInput`。
  - 反向端內建僅綁定 loopback（`127.0.0.1` / `::1` / `localhost`）並受隨機 Bearer token 保護的 Streamable HTTP MCP，搭配 Codex 本地外掛 stdio 代理（離線自動降級至共用狀態檔佇列）。
- **跨會話 ID 交接、續接與獨立審查**：支援以完整 UUID、至少 6 碼唯一前綴、`codex:<id>`、`agy:<id>` 或角色別名提取上下文並一鍵交接或發起獨立審查。
- **模型預設 Effort 與單次覆寫**：支援持久化配置每模型與每角色的預設 reasoning effort，也支援單次派發覆寫與模型簡寫（如 `6astra` → `gpt-6-astra`、`6.2astra` → `gpt-6.2-astra`、`6.2sol` → `gpt-6.2-sol`）。
- **自動釋放封存鎖定**：回合閒置後自動執行 `thread/unsubscribe` 並配置 `thread_unload_delay_secs=1`，讓 Codex Desktop 與控制台皆可直接封存／取消封存會話。
- **現代化四語系 MCP App 控制台**：內建 **繁體中文／简体中文／English／日本語** 切換與純內聯 SVG 圖示系統（完全符合嚴格 MCP App CSP），自動銜接深／淺色主題。

## 架構總覽

```text
Antigravity / Gemini (Orchestrator · 規劃與決策)
        │  MCP (stdio) + MCP App UI (ui://hoshi-flow/app.html)
        ▼
hoshi-flow (Antigravity Plugin · dist/hoshi-flow-server.mjs)
        ├──► Codex App Server (codex -c thread_unload_delay_secs=1 app-server --listen stdio://)
        │      • thread/list (useStateDbOnly: true) · thread/start (+ dynamicTools)
        │      • thread/resume · thread/unsubscribe · thread/archive · thread/unarchive
        │      • model/list · turn/start (model + effort) · turn/steer · review/start
        │      • 雙向回呼：item/tool/call · requestApproval · requestUserInput
        │
        └──◄ 本機 Streamable HTTP MCP (http://127.0.0.1:47835/mcp, loopback-only + Bearer)
               ▲
               │  即時轉送（主控離線時自動退回共用 state.json / 本機 AGY brain 讀取）
        hoshi-flow (Codex Plugin · dist/hoshi-flow-codex-mcp.mjs)
        供 Codex Desktop / CLI 會話主動回訊、讀取 AGY/Codex 上下文並交接
```

## 角色頻道與 Effort 解析順序

解析優先順序：**本次派發 `effort`** → **模型預設 Effort** → **角色預設 Effort** → **內建預設**。

| 角色 (`role`) | 名稱 | 內建模型 | 內建 Effort | 預設沙盒 | 審批策略 |
|---|---|---|---|---|---|
| `dev` | 開發會話 | `gpt-6.2-sol` | `high` | `workspace-write` | `on-request` + `auto_review` |
| `review` | 審查會話 | `gpt-6.2-astra` | `xhigh` | `read-only` | `on-request` + `auto_review` |
| `test` | 測試會話 | `gpt-6.2-sol` | `high` | `workspace-write` | `on-request` + `auto_review` |

## 暴露工具

### Antigravity / Gemini 端（`hoshi-flow_flow`）
- **核心工具（eager）**：`list_sessions`（內嵌卡片）、`send_message`、`get_reply`
- **面板入口**：`open_bridge_panel`（側邊欄 `aux_pane` + 左側全頁 `global`）
- **封存管理**：`archive_session`、`unarchive_session`
- **跨會話 ID 交接與續接**：`list_agy_conversations`、`get_session_context`、`handoff_session`
- **模型與 Effort 設定**：`configure_model_defaults`
- **雙向控制**：`respond_codex_request`、`interrupt_session`、`bind_role_session`、`get_bridge_inbox`
- **UI 內部工具（app-only）**：`app_get_dashboard_state`、`app_get_session_transcript`、`app_set_ui_preferences`

### Codex 端（`dynamicTools` 與 `hoshi-flow@hoshimoe-local` 插件）
- `notify_orchestrator`、`ask_orchestrator`、`pull_orchestrator_reply`
- `list_bridge_sessions`、`list_agy_conversations`、`get_session_context`、`handoff_session`
- `archive_session`、`unarchive_session`

## 建置、測試與安裝（透過 `hoshi-build`）

本專案以 [`.hoshi-build.yaml`](./.hoshi-build.yaml) 接入 `hoshi-build`：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow
hoshi check
hoshi build
hoshi test
hoshi run install-plugins
hoshi run smoke
```

## 本機安裝路徑

- **Antigravity Plugin**：`~/.gemini/config/plugins/hoshi-flow/`
- **Codex Local Marketplace / Plugin**：`~/.codex/marketplaces/hoshimoe-local/plugins/hoshi-flow/`
- **共用執行期與狀態目錄**：`~/.hoshi-flow/`（可透過 `HOSHI_FLOW_DATA_DIR` 覆寫）

## 安全性設計

- 反向 HTTP MCP 強制限定本機迴路位址（`127.0.0.1`、`::1`、`localhost`），拒絕綁定非 loopback 介面。
- 每次啟動動態產生 48-hex 隨機 Bearer token 並以常數時間比對驗證，`runtime.json` 以 `0600` 權限原子寫入。
- MCP App UI 所有圖示與腳本皆為內聯自包含產物，零外部資源請求，符合 `default-src 'none'` CSP。

## License

[MIT](./LICENSE)
