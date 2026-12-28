<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow Logo" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>Just say it in plain words — let Antigravity (AGY), OpenAI Codex, and Claude Desktop collaborate automatically</strong>
  </p>
  <p>
    Connect isolated <strong>Antigravity (AGY) chats</strong>, <strong>OpenAI Codex</strong>, and <strong>Claude Desktop</strong> so you can hand off tasks, sync progress, wake idle sessions, and run multi-step workflows without copy-pasting or writing protocol boilerplate.
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI Status" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="Latest Release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="Supported Agents" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="4 Languages UI" />
  </p>

  <p>
    <strong>English</strong> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.ja.md">日本語</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#just-say-it--how-to-use">How to Use</a> ·
    <a href="#example-collaborating-with-a-specific-session">Session ID Example</a> ·
    <a href="#preview-screenshots">Screenshots</a> ·
    <a href="#quick-installation">Quick Install</a> ·
    <a href="#under-the-hood--reference">Reference</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App Console — Cross-Agent Sessions, Dev/Review/Test Role Channels, and Reasoning Effort Overrides" width="100%" />
</p>

---

## Just Say It — How to Use

You do **not** need to write JSON payloads, memorize tool names, or learn any protocol. Install Hoshi Flow once, then just talk to **AGY**, **Codex**, or **Claude Desktop** in everyday language — the AI handles the rest behind the scenes.

### Everyday Examples

| Where you are | What you just say | What happens |
|---|---|---|
| **In AGY** | *"Have Codex implement the OAuth callback, then open a separate review session to audit it."* | Dispatches coding to Codex `dev` and runs an isolated read-only `review` session. |
| **In Codex** | *"Send the fix summary and modified files to AGY so it can finish the frontend."* | Delivers the update to AGY and **automatically wakes up the idle AGY conversation**. |
| **In AGY Chat A** | *"Tell the frontend AGY chat that the API fields are finalized and ask it to update the UI."* | Sends the sync straight to the sibling AGY chat and wakes it automatically. |
| **In Claude Desktop** | *"Share this architecture review with Codex dev and notify the AGY chat."* | Routes the summary to both Codex and AGY without manual copy-pasting. |
| **Anywhere** | *"Start a new AGY chat to write the docs"* / *"Open the Hoshi Flow console."* | Spawns a fresh conversation or opens the visual 4-language dashboard. |

Want a specific model or reasoning effort? Just say it naturally too — for example: *"Ask Codex review to inspect this with `6.2astra xhigh`."*

---

### Example: Collaborating with a Specific Session

When you have multiple conversations open and want one side to talk to **one exact chat** on the other side, just ask for its session ID and mention it on the other side:

#### Step 1 — Ask for the session ID on the target side

In **Antigravity (AGY)** (or in **Codex**):

> **You:** What is this conversation's session ID?
>
> **AGY:** This conversation's ID is `agy:697f3a83` (full: `agy:697f3a83-154d-4859-806b-5c32d702c962`).

*(Works the same in Codex — ask "What's this session ID?" to get e.g. `codex:01a2703a`. You can also just ask the other side to "list my current AGY / Codex sessions" to look it up automatically.)*

#### Step 2 — Mention that ID on the other side

Switch to **Codex** (or **Claude Desktop** / another **AGY** chat) and simply tell it:

> **You (in Codex):** Send a summary of these backend fixes and changed files to AGY session `697f3a83`, and ask it to update the frontend tests.

Hoshi Flow delivers the message directly to `agy:697f3a83` and **automatically wakes up that idle AGY chat** so it picks up the task right away.

Going the other way works just as simply:

> **You (in AGY):** Continue from Codex session `01a2703a` to finish the remaining unit tests, then ask `review` to check the diff.

---

## Preview Screenshots

| Stateful Multi-Agent Workflows | Cross-Agent & AGY ↔ AGY Peer Bus |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow Multi-Agent Workflow Console" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow Peer Bus" width="100%" /> |
| *Track multi-step tasks (`plan → dev → review → test`) and auto-notify the next agent when ready.* | *See messages across AGY, Codex, and Claude Desktop, and jump straight into any conversation.* |

| Antigravity (AGY) Cross-Conversation Hub | 4-Language Settings & Agent Status |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY Conversations Tab" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow Settings" width="100%" /> |
| *Browse local AGY conversations, see unread counts, and message or hand off with one click.* | *Switch between EN / 繁體中文 / 简体中文 / 日本語 and manage default models & reasoning effort.* |

---

## Quick Installation

Prebuilt, checksum-verified plugin packages for all three clients are published on [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).

### 1. Antigravity (AGY / Gemini)

1. Download **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`** from [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).
2. Extract `hoshi-flow/` into `~/.gemini/config/plugins/hoshi-flow/`.
3. Enable **Hoshi Flow** in Antigravity Plugins Manager.
   - Includes the MCP console, lifecycle hooks, and the bundled **`hoshi-flow/peer-bus` sidecar** that automatically wakes idle AGY chats and spawns new AGY conversations.

### 2. OpenAI Codex (Desktop & CLI)

1. Download **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** and extract it.
2. Run:
   ```bash
   node install-codex-plugin.mjs
   ```
   This registers `hoshi-flow@hoshimoe-local` with live hub forwarding and direct AGY wake fallback.

### 3. Claude Desktop (1-Click `.mcpb` Bundle)

1. Download **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`** from [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).
2. Double-click the `.mcpb` file (or go to **Claude Desktop → Settings → Extensions → Install**).
3. Say *"Open the Hoshi Flow console"* anytime to launch the embedded 4-language UI.

### 4. Build & Install All Three from Source

Requires **Node.js 22+**:

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

npm ci && npm run typecheck && npm run build && npm test
npm run install:plugins
```

*(If using `hoshi-build`: `hoshi setup && hoshi test && hoshi run install-plugins`.)*

### Codex account changes and updates

The AGY bridge checks the file metadata of `CODEX_HOME/auth.json` every five seconds while idle and before dispatch. It restarts its Codex child on change without reading tokens. If a turn is running, retry after it finishes. OS keychain-only changes require a manual restart. With AGY running, use `npm run restart:agy` to reload this MCP server and verify its new process and version. This can interrupt active work.

To opt in to automatic runtime updates, run `npm run restart:agy -- --auto-update`. The AGY bridge checks the latest stable GitHub release at startup and every six hours. It verifies the GitHub SHA-256 digest before replacing existing local AGY, Codex and Claude bundles. AGY reloads the bridge, other processes use the new files on next start. Remove `~/.hoshi-flow/auto-update.enabled` to disable updates.

The updater respects `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` for GitHub traffic only.

---

## What Works Out of the Box

- **AGY ↔ Codex ↔ Claude Desktop / Code**: Talk across any combination of the three tools in plain language — including **AGY ↔ AGY**, **Codex ↔ Codex**, and **Claude ↔ Claude** same-origin collaboration.
- **Unified Automatic Wakeup Across All 3 Platforms**:
  - **AGY**: Automatically wakes idle AGY chats (`agy:<id>`) or spawns new ones (`new:agy`) via Antigravity's bundled `peer-bus` sidecar (`agentapi` / `ConversationService`), with lifecycle hooks as fallback.
  - **Claude Desktop / Claude Code**: Delivers immediately to active long-poll waiters or automatically wakes idle Claude sessions (`claude:desktop`, `claude:<uuid>`, `new:claude`) via local or Claude Desktop's bundled Claude Code CLI (`--session-id` / `--resume`) with automatic reply wake-back and Claude Code lifecycle hooks (`SessionStart` / `UserPromptSubmit` / `Stop`).
  - **Codex**: Live `turn/start` or `turn/steer` via Codex App Server — works both through the live hub and in offline standalone mode.
- **Independent Roles (`dev` / `review` / `test`)**: Keep implementation (`workspace-write`) separate from code review (`read-only`, default `gpt-6.2-astra / xhigh`) and testing, with natural-language model/effort overrides (`6astra`, `6.2astra`, `6.2sol`).
- **Multi-Step Workflows**: Ask the AI to run a `feature_dev`, `bugfix`, or `parallel_review` workflow — finished tasks automatically bundle modified files & summaries and wake the next stage.
- **Interactive 4-Language Console**: Built-in MCP App dashboard (English, 繁體中文, 简体中文, 日本語) running locally with zero external network requests.

---

## Under the Hood & Reference

<details>
<summary><strong>Addressing, Roles & MCP Tools Reference</strong></summary>

Agents pick these automatically from your natural-language prompt — you never have to type them manually unless you want to:

| Target | Meaning | Delivery Behavior |
|---|---|---|
| `agy:<id or prefix>` | Existing AGY conversation | Immediately wakes idle AGY chat via bundled `peer-bus` sidecar / `agentapi`; falls back to lifecycle hooks (`SessionStart` / `PreInvocation` / `Stop`). |
| `codex:<id or prefix>` | Existing Codex thread | Live `turn/start`, or automatic `turn/steer` if already running. |
| `dev` / `review` / `test` | Codex role channels | Routes to the bound role session (or starts one with preset sandbox & effort). |
| `claude:desktop` / `claude:<id>` | Claude Desktop / Code session | Delivers immediately to active long-poll waiters, or automatically wakes local / Claude Desktop bundled Claude Code CLI (`--session-id` / `--resume`) and forwards replies back to the sender; Claude Code hooks act as fallback. |
| `new:agy` / `new:codex` / `new:claude` | Start a fresh session | Spawns a brand-new AGY conversation, Codex thread, or Claude session automatically. |
| `workflow:<wfId>` / `broadcast` | Group / broadcast channel | Syncs progress across workflow participants or all active peers. |

**Default Codex Role Presets** (override precedence: per-call `effort` → model default → role default → built-in preset):

| Role | Default Model | Default Effort | Sandbox |
|---|---|---|---|
| `dev` | `gpt-6.2-sol` | `high` | `workspace-write` |
| `review` | `gpt-6.2-astra` | `xhigh` | `read-only` |
| `test` | `gpt-6.2-sol` | `high` | `workspace-write` |

**MCP Tools**:
- Peer messaging: `send_peer_message`, `get_peer_messages`
- Workflows: `create_workflow`, `get_workflow`, `dispatch_workflow_task`, `update_workflow_task`
- Codex dispatch & handoff: `list_sessions`, `send_message`, `get_reply`, `interrupt_session`, `bind_role_session`, `list_agy_conversations`, `list_claude_sessions`, `get_session_context`, `handoff_session`, `archive_session`, `unarchive_session`, `configure_model_defaults`, `respond_codex_request`
- Console UI: `open_bridge_panel`

</details>

<details>
<summary><strong>Auto-Wake Architecture, Security & Release CI</strong></summary>

- **Automatic AGY Wakeup (`hoshi-flow/peer-bus` Sidecar)**: Antigravity automatically launches the bundled plugin sidecar, which maintains a local `0600` runtime descriptor (`~/.hoshi-flow/agy-ls.json`) and exposes a loopback-only Bearer-authenticated `/wake` & `/create` endpoint backed by `agentapi` / `ConversationService`. In non-sidecar CLI environments, run `node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env` once inside an Antigravity shell to sync the active session.
- **Security & Privacy**:
  - Loopback-only HTTP MCP (`127.0.0.1` / `::1` / `localhost`) with per-run 48-hex Bearer auth (`timingSafeEqual`) and `0600` file permissions (`runtime.json`, `agy-ls.json`).
  - Secrets are never written into `state.json`, dashboard snapshots, or hook outputs.
  - Self-contained MCP App UI (`default-src 'none'`, zero external network requests).
- **Automatic Claude Wakeup (`ClaudeSessionManager` + Claude Code Hooks)**: Targets like `claude:desktop`, `claude:<uuid>`, or `new:claude` first check for an active `get_peer_messages` long-poll waiter (`live_waiter`), and otherwise automatically discover the local or Claude Desktop bundled `claude` CLI (`--session-id` / `--resume`) with stdin prompt piping, per-session serialization, sandbox-aware permission flags, and automatic reply wake-back to the sender. `npm run install:plugins` also wires `hoshi_flow` MCP and `SessionStart`/`UserPromptSubmit`/`Stop` hooks into `~/.claude.json` & `~/.claude/settings.json`.
- **CI & Automated Releases**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) runs `typecheck`, `build`, `test`, and packaging on `ubuntu-latest` and `windows-latest` (Node 22).
  - [`.github/workflows/release.yml`](./.github/workflows/release.yml) builds all 8 bundles (`hoshi-flow-server.mjs`, `hoshi-flow-codex-mcp.mjs`, `hoshi-flow-claude-mcp.mjs`, `hoshi-flow-hook.mjs`, `hoshi-flow-sidecar.mjs`, `hoshi-flow-claude-hook.mjs`, `hoshi-flow-codex-hook.mjs`, `ui/app.html`) and publishes `.zip`, `.mcpb`, and `SHA256SUMS.txt` when pushing a tag (e.g. `git tag v0.5.1 && git push origin v0.5.1`).

</details>

---

## License

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
