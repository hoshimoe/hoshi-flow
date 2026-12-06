<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow 图标" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>跨 Agent 工作流编排与同来源跨会话通信控制台 — 全面连接 Antigravity (AGY)、OpenAI Codex 与 Claude Desktop</strong>
  </p>
  <p>
    彻底打通 <strong>Antigravity (AGY) 跨会话互传消息</strong>、多 Agent 有状态 DAG 工作流任务协调，以及 <strong>Codex / Claude Desktop</strong> 双向任务派发与独立审查 — 基于 MCP Apps（<code>SEP-1865</code>）、Claude Desktop 一键安装包（<code>.mcpb</code>）与 Antigravity 生命周期 Hook。
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI 状态" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="最新版本" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT 许可" /></a>
    <img src="https://img.shields.io/badge/MCP_Apps-SEP--1865-2563EB" alt="MCP Apps" />
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="支持平台" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="四语言界面" />
  </p>

  <p>
    <a href="./README.md">English</a> · <a href="./README.zh-TW.md">繁體中文</a> · <strong>简体中文</strong> · <a href="./README.ja.md">日本語</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#界面预览截图">预览截图</a> ·
    <a href="#antigravity-agy-跨会话互传消息实战">AGY 跨会话</a> ·
    <a href="#跨-agent-工作流与任务协调">跨 Agent 工作流</a> ·
    <a href="#快速安装各平台插件">快速安装</a> ·
    <a href="#mcp-工具总览">MCP 工具</a> ·
    <a href="#自动化打包与-release-ci-发布流程">Release CI</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App 控制台 — 开发／审查／测试角色频道与模型 Reasoning Effort 配置" width="100%" />
</p>

---

## 为什么需要 Hoshi Flow？

开发者常同时使用 **Antigravity (AGY / Gemini)**、**OpenAI Codex** 与 **Claude Desktop** 协同研发，但各个 AI 工具和不同对话窗口默认彼此隔离：Antigravity 无法直接从会话 A 向会话 B 发消息，Claude Desktop 完成的架构或安全评审无法直接同步给 Codex 开发会话，多阶段任务也缺乏依赖检查与自动回传机制。

**Hoshi Flow** 以本地回环保护的 **同侪通信总线（Peer Bus）＋ 有状态工作流引擎（DAG Workflows）＋ 交互式 MCP App 控制台** 补齐这一关键能力：

| 核心痛点 | 原生隔离对话 | 使用 Hoshi Flow |
|---|---|---|
| **Antigravity (AGY) 跨会话通信** | 同来源的两个 AGY 会话无法直接互传消息、同步进度或派发子任务。 | 原生 **`AGY ↔ AGY`** 跨会话传讯（`send_peer_message`），搭配 **生命周期 Hook 自动注入**（`SessionStart` / `PreInvocation` / `Stop`）。 |
| **跨 Agent／跨工具任务协调** | 在 Antigravity、Codex Desktop、Claude Desktop 之间反复手动复制粘贴上下文。 | 统一 **同侪总线**（`agy:<id>`、`codex:<id>`、`dev`/`review`/`test`、`claude:desktop`、`workflow:<wfId>`、`broadcast`）。 |
| **多阶段 DAG 工作流与进度同步** | 缺少上下游依赖管控，开发完成后需要手动整理改动文件清单给审查与测试。 | 内置 `feature_dev`、`bugfix`、`parallel_review` 等模板，自动校验 `depends_on`、汇总上游摘要与文件，任务完成时自动解锁并通知下游负责人。 |
| **角色隔离与独立代码审查** | 编码与审查混在同一上下文，容易产生盲点或误改代码。 | 独立 **开发（`dev`）**、**审查（`review`，默认 `read-only` / `xhigh`）**、**测试（`test`）** 频道，支持按模型默认与单次覆盖 reasoning effort。 |
| **Claude Desktop 深度集成** | 需要手动编辑 JSON，缺乏统一面板，也无法与 AGY／Codex 共享任务进度。 | 提供 **一键安装 `.mcpb` 扩展包**，在 Claude Desktop 内直接渲染四语言 **Hoshi Flow MCP App 交互控制台**，并支持离线共享状态队列。 |

---

## 界面预览截图

| 有状态多 Agent 工作流管线（DAG Workflows） | 同侪通信总线（AGY ↔ AGY · Codex · Claude Desktop） |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow 多 Agent 工作流控制台 — 任务依赖、总进度条与一键派发" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow 同侪总线 — AGY 跨会话、Claude Desktop 与 Codex 双向通信" width="100%" /> |
| *实时跟踪阶段依赖（`depends_on`）、总进度条、一键派发至 Codex／AGY／Claude 与工作流广播同步。* | *向任意 `agy:<id>`、`codex:<id>`、`claude:desktop` 或 `workflow:<id>` 发送消息或任务，并一键送入当前对话。* |

| Antigravity (AGY) 跨会话中枢（浅色主题） | 四语言切换、三平台生态状态与 Effort 默认配置 |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY 对话分页 — 未读同侪徽标、行内 AGY 跨会话发送与一键交接" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow 设置页 — 四语言切换、AGY／Codex／Claude Desktop 连接状态与模型 Effort 配置" width="100%" /> |
| *浏览本地 AGY 对话 ID、查看未读同侪数量、展开行内发送框直接向另一个 AGY 对话传递任务。* | *支持 简体中文／繁體中文／English／日本語 持久化切换，统一管理三平台状态与各模型默认 Effort。* |

---

## Antigravity (AGY) 跨会话互传消息实战

Antigravity 原生不允许不同对话窗口直接互相发消息。安装 Hoshi Flow 后，你可以同时开启多个职责明确的 AGY 会话（例如「架构与后端主控会话」与「前端 UI 开发会话」），直接互传接口契约、进度同步与子任务，并由生命周期 Hook 自动投递：

```mermaid
sequenceDiagram
  autonumber
  participant A as AGY 会话 A (agy:20b00001)
  participant HF as Hoshi Flow MCP Server
  participant ST as 共享状态 (~/.hoshi-flow/state.json)
  participant HK as AGY 生命周期 Hook (hooks.json)
  participant B as AGY 会话 B (agy:20b00002)

  A->>HF: send_peer_message(from="agy:20b00001", to="agy:20b00002", kind="task", ...)
  HF->>ST: 写入同侪消息 #19（status: queued）并注册双边地址
  Note over B,HK: 会话 B 下一次 PreInvocation（或高优任务触发受保护 Stop）
  HK->>ST: 无锁只读快筛 → 原子领取（delivered_hook）
  HK-->>B: 自动注入 systemMessage（保证仅投递一次）
  B->>HF: send_peer_message(from="agy:20b00002", to="agy:20b00001", kind="reply", ...)
  HF->>ST: 写入回复 #20 → 唤醒等待者或自动注入回会话 A
```

### 自动投递生命周期 Hook 机制

插件内置 `hooks.json` 与 `dist/hoshi-flow-hook.mjs`：

1. **`SessionStart`**：新会话启动时自动注册自身标准地址（`agy:<conversationId>`），告知模型自身 ID，并注入已有排队消息。
2. **`PreInvocation`**：每次调用模型前执行毫秒级只读快筛；仅在有新消息到达时原子领取并注入完整上下文（发送方、工作流／任务 ID、相关文件与回复方法），**不重复投递、不阻塞常规回合**。
3. **`Stop`（严格防死循环守卫）**：仅当 `!continuationActive && terminationReason === "NO_TOOL_CALL"` 且收到高优先级／`task`／`blocker` 直达消息时自动续跑一次；用户取消（`USER_CANCELED`）或出错时绝不介入。

### 实战调用示例（AGY 会话 A → AGY 会话 B）

```json
{
  "tool": "send_peer_message",
  "arguments": {
    "from_session": "agy:20b00001-0000-4000-8000-000000000001",
    "to": "agy:20b00002-0000-4000-8000-000000000002",
    "kind": "task",
    "priority": "high",
    "title": "对接已定稿的 PKCE Token 接口至 /auth/callback",
    "message": "Codex 开发会话已完成后端 PKCE 验证与 Refresh Token 轮换，请按附档契约更新前端登录回调并在测试通过后回复。",
    "files": ["src/auth/pkce.ts", "openapi/auth.yaml"]
  }
}
```

---

## 跨 Agent 工作流与任务协调

Hoshi Flow 将 **Antigravity (AGY)**、**OpenAI Codex** 与 **Claude Desktop** 接入同一套同侪总线与 DAG 工作流引擎：

```mermaid
flowchart LR
  subgraph AGY["Antigravity (AGY / Gemini)"]
    AGY1["AGY 会话 A<br/>(主控规划)"]
    AGY2["AGY 会话 B<br/>(同源协作)"]
  end

  subgraph CLAUDE["Claude Desktop"]
    CD["Claude Desktop<br/>(claude:desktop ＋ 内嵌 MCP App UI)"]
  end

  subgraph HUB["Hoshi Flow 本地枢纽 (~/.hoshi-flow)"]
    BUS["同侪通信总线 ＋ DAG 工作流引擎<br/>Loopback HTTP MCP (Bearer 认证)"]
  end

  subgraph CODEX["OpenAI Codex App Server"]
    DEV["开发频道 dev<br/>(workspace-write)"]
    REV["审查频道 review<br/>(read-only · xhigh)"]
    TST["测试频道 test<br/>(workspace-write)"]
  end

  AGY1 <-->|"stdio MCP ＋ Hooks"| HUB
  AGY2 <-->|"生命周期 Hooks"| HUB
  CD <-->|"MCPB (.mcpb) ＋ MCP App UI"| HUB
  HUB <-->|"App Server JSON-RPC ＋ dynamicTools"| DEV
  HUB <-->|"review/start ＋ dynamicTools"| REV
  HUB <-->|"turn/start ＋ turn/steer"| TST
```

### 同侪寻址速查表

| 目标地址（`to`） | 目标对象 | 投递行为 |
|---|---|---|
| `agy:<UUID 或前缀>` | 已有 Antigravity 对话 | 入队 → 由生命周期 Hook 自动注入目标对话 |
| `codex:<UUID 或前缀>` | 已有 Codex 会话 | 实时启动回合，若回合进行中则自动 `turn/steer` 引导 |
| `dev` / `review` / `test` | Codex 角色工作流频道 | 自动路由至已绑定角色会话，或按默认模型／Effort／沙箱新建会话 |
| `claude:desktop` / `claude:<id>` | Claude Desktop 会话 | 写入同侪总线 → 支持 `get_peer_messages` 长轮询或在内嵌 MCP App 实时查看 |
| `workflow:<wfId>` | 指定工作流频道 | 同步给工作流全体参与者并展示于工作流面板 |
| `broadcast` | 全体活跃同侪 | 广播至所有会话，并为每个接收方独立维护已读状态 |
| `new:codex` / `new:agy` | 新建会话 | 立即启动新 Codex 会话（或返回 AGY 启动负载 `launchPayload`） |

---

## 快速安装各平台插件

所有预构建并附带 SHA-256 校验的插件包均自动发布于 [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases)：

### 1. Claude Desktop（一键安装 `.mcpb`）

1. 从 [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases) 下载 **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`**。
2. 双击 `.mcpb` 文件（或在 **Claude Desktop → Settings → Extensions** 导入）即可一键安装。
3. 可选填自定义 **Claude Peer ID**（默认 `claude:desktop`），**Shared Data Directory** 留空即可与 Antigravity／Codex 自动共享 `~/.hoshi-flow`。
4. 直接对 Claude 说「打开 Hoshi Flow 控制台」（`open_bridge_panel`），即可在 Claude Desktop 内直接渲染四语言交互式 MCP App 面板。

### 2. Antigravity (AGY)

1. 下载 **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`**。
2. 将压缩包中的 `hoshi-flow/` 解压至 `~/.gemini/config/plugins/hoshi-flow/`（内置 `mcp_config.json`、`hooks.json`、`dist/hoshi-flow-hook.mjs` 与 `ui/app.html`）。
3. 在 Antigravity Plugins Manager 中启用 **Hoshi Flow**。

### 3. OpenAI Codex (Desktop / CLI)

1. 下载 **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** 并解压。
2. 运行内置跨平台安装脚本：
   ```bash
   node install-codex-plugin.mjs
   ```

### 4. 从源码构建并一键安装全部三平台（`hoshi-build` / `npm`）

需要 **Node.js 22+**：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

hoshi setup                    # 安装依赖（npm ci）
hoshi test                     # 完整检查、构建与测试（typecheck / build / test）
hoshi run install-plugins      # 同步安装 Antigravity、Codex 与 Claude Desktop 插件
hoshi run package-plugins      # 打包 release/*.zip、release/*.mcpb 与 SHA256SUMS.txt
hoshi run smoke                # 运行真实 Codex App Server 端到端连通性冒烟测试
```

---

## MCP 工具总览

Effort 解析优先级：**本次 `effort`** → **模型默认（`configure_model_defaults`）** → **角色默认** → **内置预设**；全面支持模型简写（如 `6astra` → `gpt-6-astra`、`6.2astra` → `gpt-6.2-astra`、`6.2sol` → `gpt-6.2-sol`）。

| 功能分类 | 工具清单 | AGY | Claude Desktop | Codex |
|---|---|:---:|:---:|:---:|
| **同侪通信总线** | `send_peer_message`, `get_peer_messages` | Eager | 支持（实时＋离线） | 支持（实时＋离线） |
| **有状态 DAG 工作流** | `create_workflow`, `get_workflow`, `update_workflow_task`, `dispatch_workflow_task` | 支持 | 支持（实时＋离线） | 支持（实时＋离线） |
| **交互式 MCP App 控制台** | `open_bridge_panel`, `app_get_dashboard_state`, `app_get_session_transcript`, `app_set_ui_preferences` | 侧边栏＋全页 | 对话内嵌面板 | — |
| **Codex 角色派发与引导** | `list_sessions`, `send_message`, `get_reply`, `interrupt_session`, `bind_role_session` | 支持 | 支持（转发枢纽） | `list_bridge_sessions` |
| **跨会话上下文与交接** | `list_agy_conversations`, `get_session_context`, `handoff_session` | 支持 | 支持（含本地 AGY） | 支持（含本地 AGY） |
| **归档与 Effort 配置** | `archive_session`, `unarchive_session`, `configure_model_defaults`, `respond_codex_request`, `get_bridge_inbox` | 支持 | 支持 | 归档／取消归档 |

---

## 自动化打包与 Release CI 发布流程

- **持续集成（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）**：每次推送 `main` 或发起 PR 时，在 `ubuntu-latest` 与 `windows-latest`（Node 22）自动执行 `typecheck`、`build`、`test`、插件打包与 `SHA256SUMS.txt` 校验。
- **自动发布（[`.github/workflows/release.yml`](./.github/workflows/release.yml)）**：推送版本标签（如 `git tag v0.4.1 && git push origin v0.4.1`）或手动触发 `workflow_dispatch` 后，自动核对 `package.json` 版本号并发布 GitHub Release，附带：
  - `hoshi-flow-v<ver>-claude-desktop.mcpb`（Claude Desktop 一键安装包）
  - `hoshi-flow-v<ver>-antigravity-plugin.zip`（Antigravity 插件含自动投递 Hooks）
  - `hoshi-flow-v<ver>-codex-plugin.zip`（Codex 本地市场插件含安装助手）
  - `SHA256SUMS.txt`

---

## 安全与隐私架构

- **严格 Loopback 绑定**：反向 HTTP MCP 仅允许监听 `127.0.0.1` / `::1` / `localhost`，启动随机生成 48-hex Bearer token 并以常量时间比对校验，`runtime.json` 权限锁定 `0600`。
- **零凭据落盘**：Antigravity Hook 仅读写本地共享 `~/.hoshi-flow/state.json`，绝不落盘任何 CSRF 令牌，异常时自动降级返回 `{}`。
- **严格 CSP 自包含 UI**：所有前端 JS、CSS 与内联 SVG 图标单文件打包，零外部网络请求（`default-src 'none'`）。
- **状态自动保洁**：逾期待处理请求自动过期，会话与工作流归档时自动联动清理残留等待项、已读计数与 `workflowIds`。

## 许可证

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
