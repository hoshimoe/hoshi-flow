# Hoshi Flow

**Cross-Agent & Same-Origin Workflow Orchestration Console (MCP App + Lifecycle Hooks)**  
跨 Agent 與同來源對話（**AGY ↔ AGY** · **Codex ↔ Codex** · **AGY ↔ Codex**，下一步擴展 **Claude Code**）的任務派發、進度同步、同儕互傳訊息與多階段工作流編排工具。

## 核心特性

- **同來源與跨平台同儕通訊匯流排（Peer Bus）**：
  - 補齊 Antigravity 原生不支援的 **AGY ↔ AGY 跨對話互傳訊息／進度同步／子任務派發**，同時統一支援 **Codex ↔ Codex**、**AGY ↔ Codex**、工作流頻道（`workflow:<wfId>`）與全體廣播（`broadcast`）。
  - 支援 `send_peer_message`、`get_peer_messages`（含 `wait_seconds` 長輪詢與 `ack_up_to_seq` 每收件者獨立已讀追蹤）。
- **Antigravity 生命週期 Hook 自動投遞**：
  - 內建 `hooks.json` 與 `dist/hoshi-flow-hook.mjs`：
    - `SessionStart`：自動註冊目前 AGY 對話並注入自身標準位址（`agy:<conversationId>`）與待收同儕訊息。
    - `PreInvocation`：每次模型推論前以唯讀快速路徑檢查並自動注入新抵達的同儕訊息（零阻塞、零重複投遞）。
    - `Stop`：在回合正常結束（`NO_TOOL_CALL`）且非續跑中（`!continuationActive`）時，若收到高優先／任務／阻塞同儕訊息自動續跑一次（嚴格防無限迴圈）。
- **有狀態多 Agent 工作流引擎（Workflow Engine）**：
  - 支援內建範本（`feature_dev`、`bugfix`、`parallel_review`）與自訂 DAG 任務相依性（`depends_on`）。
  - 透過 `dispatch_workflow_task` 自動檢查上游相依完成狀態並附帶上游成果摘要／檔案清單派發任務；透過 `update_workflow_task` 更新進度後自動廣播至工作流頻道、通知 `owner` 並喚醒新解除阻塞的下游任務負責人。
- **三類獨立角色工作流頻道**：開發（`dev`）、審查（`review`，預設 `read-only`）、測試（`test`），支援進行中回合自動 `turn/steer` 引導與即時中斷。
- **跨會話 ID 交接、續接與獨立審查**：支援以完整 UUID、至少 6 碼唯一前綴、`codex:<id>`、`agy:<id>` 或角色別名提取上下文並一鍵交接或發起獨立審查。
- **模型預設 Effort 與單次覆寫**：支援持久化配置每模型與每角色的預設 reasoning effort，並支援常用簡寫（`6astra` → `gpt-6-astra`、`6.2astra` → `gpt-6.2-astra`、`6.2sol` → `gpt-6.2-sol`）。
- **自動釋放封存鎖定**：回合閒置後自動執行 `thread/unsubscribe` 並配置 `thread_unload_delay_secs=1`，讓 Codex Desktop 與控制台皆可直接封存／取消封存會話。
- **現代化四語系 MCP App 控制台**：內建 **繁體中文／简体中文／English／日本語** 切換與純內聯 SVG 圖示系統（符合嚴格 `default-src 'none'` CSP），提供工作流管線面板、AGY 同儕直傳與同儕匯流排一鍵送入目前對話。

## 架構總覽

```text
Antigravity / Gemini 對話 A ◄─── hooks.json (SessionStart / PreInvocation / Stop) ───► Antigravity / Gemini 對話 B
        │  MCP (stdio) + MCP App UI (ui://hoshi-flow/app.html)                                  │
        ▼                                                                                       ▼
hoshi-flow (Antigravity Plugin · dist/hoshi-flow-server.mjs + dist/hoshi-flow-hook.mjs) ◄──► ~/.hoshi-flow/state.json
        ├──► Codex App Server (codex -c thread_unload_delay_secs=1 app-server --listen stdio://)
        │      • 開發 (dev) / 審查 (review) / 測試 (test) 獨立會話 + dynamicTools (Peer Bus + Workflows)
        │      • thread/list · thread/start · thread/resume · thread/unsubscribe · thread/archive · turn/steer
        │
        └──◄ 本機 Streamable HTTP MCP (http://127.0.0.1:47835/mcp, loopback-only + Bearer)
               ▲
               │  即時轉送（主控離線時自動退回共用 state.json / 本機 AGY brain 讀取）
        hoshi-flow (Codex Plugin · dist/hoshi-flow-codex-mcp.mjs)
        供 Codex Desktop / CLI 會話與其他 Codex／AGY 會話互傳訊息、同步工作流與跨會話交接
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
- **核心工具（eager）**：`list_sessions`（內嵌卡片）、`send_message`、`get_reply`、`send_peer_message`、`get_peer_messages`
- **工作流編排**：`create_workflow`、`get_workflow`、`update_workflow_task`、`dispatch_workflow_task`
- **面板入口**：`open_bridge_panel`（側邊欄 `aux_pane` + 左側全頁 `global`）
- **封存管理**：`archive_session`、`unarchive_session`
- **跨會話 ID 交接與續接**：`list_agy_conversations`、`get_session_context`、`handoff_session`
- **模型與 Effort 設定**：`configure_model_defaults`
- **雙向控制**：`respond_codex_request`、`interrupt_session`、`bind_role_session`、`get_bridge_inbox`
- **UI 內部工具（app-only）**：`app_get_dashboard_state`、`app_get_session_transcript`、`app_set_ui_preferences`

### Codex 端（`dynamicTools` 與 `hoshi-flow@hoshimoe-local` 插件）
- **同儕通訊與工作流**：`send_peer_message`、`get_peer_messages`、`create_workflow`、`get_workflow`、`update_workflow_task`、`dispatch_workflow_task`
- **主控雙向回報與跨會話操作**：`notify_orchestrator`、`ask_orchestrator`、`pull_orchestrator_reply`、`list_bridge_sessions`、`list_agy_conversations`、`get_session_context`、`handoff_session`、`archive_session`、`unarchive_session`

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

- **Antigravity Plugin**：`~/.gemini/config/plugins/hoshi-flow/`（含 `hooks.json`、`mcp_config.json`、`dist/hoshi-flow-hook.mjs`）
- **Codex Local Marketplace / Plugin**：`~/.codex/marketplaces/hoshimoe-local/plugins/hoshi-flow/`
- **共用執行期與狀態目錄**：`~/.hoshi-flow/`（可透過 `HOSHI_FLOW_DATA_DIR` 覆寫）

## 安全性設計

- 反向 HTTP MCP 強制限定本機迴路位址（`127.0.0.1`、`::1`、`localhost`），拒絕綁定非 loopback 介面。
- 每次啟動動態產生 48-hex 隨機 Bearer token 並以常數時間比對驗證，`runtime.json` 以 `0600` 權限原子寫入。
- Antigravity 生命週期 Hook 嚴格只讀寫本機共用狀態、不持久化任何 CSRF 權杖，並在例外時安全降級輸出 `{}`。
- MCP App UI 所有圖示與腳本皆為內聯自包含產物，零外部資源請求，符合 `default-src 'none'` CSP。

## License

[MIT](./LICENSE)
