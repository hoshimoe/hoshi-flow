<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow 图标" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>用自然语言直接说，就能让 Antigravity (AGY)、OpenAI Codex 与 Claude Desktop 自动协作</strong>
  </p>
  <p>
    打通 <strong>Antigravity (AGY) 跨会话</strong>、<strong>OpenAI Codex</strong> 与 <strong>Claude Desktop</strong> — 不用复制粘贴、不用背工具名、不用写 JSON 协议，直接用说的就能互传进度、交接任务、自动唤醒对方会话。
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI 状态" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="最新版本" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT 许可" /></a>
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="支持平台" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="四语言界面" />
  </p>

  <p>
    <a href="./README.md">English</a> · <a href="./README.zh-TW.md">繁體中文</a> · <strong>简体中文</strong> · <a href="./README.ja.md">日本語</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#使用方式直接用说的就好">使用方式</a> ·
    <a href="#实战例子指定特定会话协作先问会话-id再到另一边指定">指定会话示例</a> ·
    <a href="#界面预览截图">预览截图</a> ·
    <a href="#快速安装各平台插件">快速安装</a> ·
    <a href="#进阶细节与参考资料">参考资料</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App 控制台 — 开发／审查／测试角色频道与模型 Reasoning Effort 配置" width="100%" />
</p>

---

## 使用方式：直接用说的就好

你**不需要**写任何 JSON、不用记工具名、也不用了解底层协议。装好插件后，在 **AGY**、**Codex** 或 **Claude Desktop** 里直接用平时的文字告诉它要和哪一边协作，AI 会自动完成剩下的事。

### 日常一句话就能做到的事

| 你目前在哪里 | 直接这样说就好 | 系统会自动完成什么 |
|---|---|---|
| **在 AGY 里** | 「让 Codex 帮我实现这个 OAuth 回调，写完再开一个独立的 review 会话帮我审查。」 | 自动派给 Codex 开发会话实现，完成后交由独立的只读审查会话检查。 |
| **在 Codex 里** | 「把这次修复重点和改动文件传给 AGY 那边，让它接着补齐前端。」 | 自动投递给 AGY，并**立即自动唤醒空闲中的 AGY 对话**继续处理。 |
| **在 AGY 会话 A** | 「通知负责前端的那个 AGY 对话，API 字段已经定稿，请它更新界面。」 | 直接发消息给同来源的另一个 AGY 对话并自动唤醒它。 |
| **在 Claude Desktop** | 「把这份架构评估同步给 Codex 开发会话，顺便通知 AGY 主控。」 | 一句话同时同步给 Codex 和 AGY，完全不用手动复制粘贴。 |
| **任一平台** | 「帮我开一个新的 AGY 对话写文档」／「打开 Hoshi Flow 控制台」 | 自动创建并启动新对话，或展开四语言可视化控制台。 |

要指定模型或推理强度也同样用说的就行，例如：「让 Codex `review` 用 `6.2astra xhigh` 帮我检查这批改动。」

---

### 实战例子：指定特定会话协作（先问会话 ID，再到另一边指定）

如果你同时开了多个对话窗口，想让另一边精准连到**某一个特定会话**，只需两步、全程用说的：

#### 第 1 步：在想被连上的那一边，直接问它的会话 ID

例如在 **Antigravity (AGY)** 里（在 **Codex** 里也完全一样）：

> **你：** 这个对话的会话 ID 是什么？
>
> **AGY：** 这个对话的会话 ID 是 `agy:697f3a83`（完整：`agy:697f3a83-154d-4859-806b-5c32d702c962`）。

*（在 Codex 里问「这个会话 ID 是多少？」会得到类似 `codex:01a2703a`；也可以直接在另一边说「帮我列出当前的 AGY／Codex 会话」，让它自己查。）*

#### 第 2 步：切到另一边，带着这个会话 ID 直接交代任务

切到 **Codex**（或 **Claude Desktop**、另一个 **AGY** 对话），直接说：

> **你（在 Codex 里）：** 把刚才的修复摘要和改动文件传给 AGY 会话 `697f3a83`，请它帮我补齐前端验证测试。

Hoshi Flow 会把消息精准送到 `agy:697f3a83`，并且**自动唤醒空闲中的 AGY 对话**立即接手工作，你完全不用切回去手动触发。

反过来也同样简单：

> **你（在 AGY 里）：** 接续 Codex 会话 `01a2703a` 的进度把剩下的单元测试补完，做完再请 `review` 审查 diff。

---

## 界面预览截图

| 多 Agent 工作流看板 | 同侪通信总线（AGY ↔ AGY · Codex · Claude） |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow 多 Agent 工作流控制台" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow 同侪总线" width="100%" /> |
| *跟踪多阶段任务（规划 → 开发 → 审查 → 测试），完成后自动唤醒下一关。* | *集中查看三平台之间的消息记录，一键送入当前对话或回复。* |

| Antigravity (AGY) 跨会话总览 | 四语言界面与三平台连接状态 |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY 对话分页" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow 设置页" width="100%" /> |
| *一览本地 AGY 对话 ID、未读数，可直接发讯或交接。* | *支持简中／繁中／English／日本語，管理三平台状态与默认 Effort。* |

---

## 快速安装各平台插件

预构建并附带 SHA-256 校验的跨平台插件包均发布于 [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases)：

### 1. Antigravity (AGY)

1. 下载 **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`**。
2. 将压缩包中的 `hoshi-flow/` 解压至 `~/.gemini/config/plugins/hoshi-flow/`。
3. 在 Antigravity Plugins Manager 中启用 **Hoshi Flow**。
   - 内置 MCP 控制台、生命周期 Hook 以及 **`hoshi-flow/peer-bus` Sidecar**（自动唤醒空闲 AGY 对话与新建 AGY 对话）。

### 2. OpenAI Codex (Desktop / CLI)

1. 下载 **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** 并解压。
2. 运行安装脚本：
   ```bash
   node install-codex-plugin.mjs
   ```
   自动注册 `hoshi-flow@hoshimoe-local`，支持实时枢纽转发与离线直连唤醒 AGY。

### 3. Claude Desktop（一键安装 `.mcpb`）

1. 下载 **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`**。
2. 双击 `.mcpb` 文件（或在 **Claude Desktop → Settings → Extensions** 导入）即可一键安装。
3. 随时对 Claude 说「打开 Hoshi Flow 控制台」，即可在对话内直接操作四语言面板。

### 4. 从源码一键构建并安装全部三平台

需要 **Node.js 22+**：

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

npm ci && npm run typecheck && npm run build && npm test
npm run install:plugins
```

*（如果安装了 `hoshi-build`，也可直接运行 `hoshi setup && hoshi test && hoshi run install-plugins`。）*

### Codex 账号切换与插件更新

AGY 桥接服务空闲时每 5 秒检查一次 `CODEX_HOME/auth.json` 的文件信息，派发任务前也会检查。文件变化时自动重建 Codex 子进程，不读取令牌。如有任务正在运行，请在结束后重试。仅使用系统钥匙串时需要手动重启。在 AGY 运行时执行 `npm run restart:agy` 可单独重启该 MCP 服务并校验新进程及版本，运行中的任务可能中断。

执行 `npm run restart:agy -- --auto-update` 可开启自动更新。AGY 桥接服务启动后及每 6 小时检查 GitHub 最新稳定版，校验 GitHub 提供的 SHA-256 后更新本机已有的 AGY、Codex 和 Claude 运行文件。AGY 会重新加载桥接服务，其他进程下次启动时生效。删除 `~/.hoshi-flow/auto-update.enabled` 即可关闭。

更新器仅对 GitHub 下载使用 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`。

---

## 开箱即用的核心能力

- **三平台自由互通与全自动唤醒**：`AGY ↔ Codex ↔ Claude Desktop / Code`，以及同来源的 `AGY ↔ AGY`、`Codex ↔ Codex`、`Claude ↔ Claude`，全程自然语言驱动；**三平台均支持自动唤醒空闲会话与新建会话**（AGY 通过内置 Sidecar／`agentapi`、Claude 通过活跃等待者或本地／Claude Desktop 内置 Claude Code CLI 与生命周期 Hook、Codex 通过 App Server 在线与离线直连）。
- **独立角色分工（开发／审查／测试）**：实现（`workspace-write`）与审查（`read-only`，默认 `gpt-6.2-astra / xhigh`）隔离上下文，避免盲点与误改。
- **多阶段工作流自动接力**：内置 `feature_dev`、`bugfix`、`parallel_review` 等流程，上一阶段完成自动汇总改动文件与摘要并通知下一阶段。
- **本地四语言交互控制台**：内嵌于 Antigravity 与 Claude Desktop，支持简体中文／繁體中文／English／日本語，零外部网络请求。

---

## 进阶细节与参考资料

<details>
<summary><strong>会话地址格式、角色默认与 MCP 工具总览</strong></summary>

平时直接用自然语言说即可，AI 会自动对应以下地址与工具：

| 目标地址 | 对象 | 投递行为 |
|---|---|---|
| `agy:<UUID 或前缀>` | 已有 AGY 对话 | 通过内置 `peer-bus` Sidecar／`agentapi` 立即自动唤醒空闲对话；未启用 Sidecar 时由生命周期 Hook 自动注入。 |
| `codex:<UUID 或前缀>` | 已有 Codex 会话 | 实时启动新回合；若正在执行则自动 `turn/steer` 中途引导。 |
| `dev` / `review` / `test` | Codex 角色频道 | 路由至已绑定角色会话，或按默认模型／沙箱新建会话。 |
| `claude:desktop` / `claude:<id>` | Claude Desktop / Code | 若 Claude 正在长轮询则立即送达，否则自动唤醒本地／Claude Desktop 内置 Claude Code CLI（`--session-id` / `--resume`）执行并自动回传回复给发送方；另附 Claude Code 生命周期 Hook 兜底。 |
| `new:agy` / `new:codex` / `new:claude` | 新建会话 | 自动创建并启动新的 AGY 对话、Codex 会话或 Claude 会话。 |
| `workflow:<wfId>` / `broadcast` | 工作流／全体广播 | 同步给工作流参与者或全体活跃会话。 |

**Codex 角色默认值**（Effort 优先级：本次指定 → 模型默认 → 角色默认 → 内置预设；支持 `6astra`、`6.2astra`、`6.2sol` 简写）：

| 角色 | 默认模型 | 默认 Effort | 沙箱权限 |
|---|---|---|---|
| `dev` | `gpt-6.2-sol` | `high` | `workspace-write` |
| `review` | `gpt-6.2-astra` | `xhigh` | `read-only` |
| `test` | `gpt-6.2-sol` | `high` | `workspace-write` |

**MCP 工具清单**：
- 同侪通信：`send_peer_message`、`get_peer_messages`
- 工作流：`create_workflow`、`get_workflow`、`dispatch_workflow_task`、`update_workflow_task`
- 会话与交接：`list_sessions`、`send_message`、`get_reply`、`interrupt_session`、`bind_role_session`、`list_agy_conversations`、`list_claude_sessions`、`get_session_context`、`handoff_session`、`archive_session`、`unarchive_session`、`configure_model_defaults`、`respond_codex_request`
- 控制台：`open_bridge_panel`

</details>

<details>
<summary><strong>自动唤醒机制、安全性设计与 Release CI</strong></summary>

- **AGY 自动唤醒（`hoshi-flow/peer-bus` Sidecar）**：Antigravity 会自动启动插件内置的 Sidecar，维护本地 `0600` 权限的 `~/.hoshi-flow/agy-ls.json`，通过仅限本地回环并带 Bearer 校验的 `/wake` 与 `/create` 端点调用 `agentapi` / `ConversationService`。在未启用 Sidecar 的纯 CLI 环境中，可在 Antigravity Shell 执行一次 `node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env` 同步连接。
- **安全与隐私**：
  - 仅监听本地回环（`127.0.0.1` / `::1` / `localhost`），每次启动随机生成 48-hex Bearer token 并采用常量时间比对，`runtime.json` 与 `agy-ls.json` 权限均锁定 `0600`。
  - 令牌绝不写入 `state.json`、面板快照或 Hook 输出。
  - 自包含 UI（`default-src 'none'`），零外部网络请求。
- **CI 与自动发版**：
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) 在 `ubuntu-latest` 与 `windows-latest`（Node 22）自动执行 `typecheck`、`build`、`test` 与打包校验。
  - [`.github/workflows/release.yml`](./.github/workflows/release.yml) 推送版本标签（如 `git tag v0.5.1 && git push origin v0.5.1`）即自动构建全部 7 份产物（含 `hoshi-flow-sidecar.mjs` 与 `hoshi-flow-claude-hook.mjs`）并发布 `.zip`、`.mcpb` 与 `SHA256SUMS.txt`。

</details>

---

## 许可证

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
