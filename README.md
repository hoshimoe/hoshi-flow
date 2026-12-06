<div align="center">
  <img src="./assets/logo.svg" alt="Hoshi Flow Logo" width="88" height="88" />
  <h1>Hoshi Flow</h1>
  <p>
    <strong>Cross-Agent Workflow Orchestration &amp; Cross-Session Peer Messaging for Antigravity (AGY), OpenAI Codex, and Claude Desktop</strong>
  </p>
  <p>
    Send messages between isolated <strong>Antigravity (AGY) conversations</strong>, coordinate stateful multi-agent DAG workflows, and dispatch tasks bidirectionally across <strong>OpenAI Codex</strong> and <strong>Claude Desktop</strong> — powered by MCP Apps (<code>SEP-1865</code>), MCP Bundles (<code>.mcpb</code>), and Antigravity Lifecycle Hooks.
  </p>

  <p>
    <a href="https://github.com/hoshimoe/hoshi-flow/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hoshimoe/hoshi-flow/ci.yml?branch=main&label=CI&logo=github" alt="CI Status" /></a>
    <a href="https://github.com/hoshimoe/hoshi-flow/releases"><img src="https://img.shields.io/github/v/release/hoshimoe/hoshi-flow?include_prereleases&label=Release&color=4F46E5" alt="Latest Release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/MCP_Apps-SEP--1865-2563EB" alt="MCP Apps SEP-1865" />
    <img src="https://img.shields.io/badge/Agents-Antigravity_%7C_Codex_%7C_Claude_Desktop-0EA5E9" alt="Supported Agents" />
    <img src="https://img.shields.io/badge/UI-EN_%7C_%E7%B9%81%E4%B8%AD_%7C_%E7%AE%80%E4%B8%AD_%7C_%E6%97%A5%E6%9C%AC%E8%AA%9E-6366F1" alt="4 Languages UI" />
  </p>

  <p>
    <strong>English</strong> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.ja.md">日本語</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="#preview-screenshots">Screenshots</a> ·
    <a href="#antigravity-agy-cross-conversation-messaging">AGY Cross-Session</a> ·
    <a href="#cross-agent-workflow-orchestration">Workflows</a> ·
    <a href="#quick-installation">Quick Install</a> ·
    <a href="#mcp-tool-reference">MCP Tools</a> ·
    <a href="#release--packaging-pipeline">Release CI</a>
  </p>
</div>

<p align="center">
  <img src="./docs/screenshots/console-sessions.png" alt="Hoshi Flow MCP App Console — Cross-Agent Sessions, Dev/Review/Test Role Channels, and Reasoning Effort Overrides" width="100%" />
</p>

---

## Why Hoshi Flow?

Modern AI coding tools (**Antigravity / Gemini**, **OpenAI Codex**, and **Claude Desktop**) excel at different stages of engineering — yet every chat window lives in an isolated silo. You cannot natively send a message from one Antigravity conversation to another, hand off a Claude Desktop threat model directly into a Codex `dev` session, or coordinate dependent tasks across tools without endless manual copy-pasting.

**Hoshi Flow** solves this by acting as a local, loopback-secured **inter-agent messaging bus + stateful workflow orchestrator + interactive MCP App console**:

| Problem | Without Hoshi Flow | With Hoshi Flow |
|---|---|---|
| **Antigravity (AGY) Cross-Conversation Messaging** | AGY conversations are completely isolated; chat A cannot notify or delegate work to chat B. | Direct **`AGY ↔ AGY`** messaging (`send_peer_message`) with **automatic lifecycle hook injection** (`SessionStart` / `PreInvocation` / `Stop`). |
| **Cross-Agent Collaboration (`AGY ↔ Codex ↔ Claude`)** | Manually copying diffs, prompts, and review feedback between Antigravity, Codex Desktop, and Claude Desktop. | Unified **Peer Bus** (`agy:<id>`, `codex:<id>`, `dev`/`review`/`test`, `claude:desktop`, `workflow:<wfId>`, `broadcast`) with live delivery & shared local queue. |
| **Multi-Stage Task Coordination** | Ad-hoc prompts with no dependency tracking, lost context, and manual handoffs between Dev, Review, and Test. | **Stateful DAG Workflow Engine** (`feature_dev`, `bugfix`, `parallel_review`, `custom`) with dependency checks, upstream file/summary bundling, and automatic unblock notifications. |
| **Independent Code Review & Role Isolation** | Running implementation and code review in the same context biases reviews and risks accidental edits. | Isolated **Dev** (`workspace-write`), **Review** (`read-only`, `gpt-6.2-astra / xhigh`), and **Test** channels with per-model & per-call reasoning effort overrides. |
| **Claude Desktop Integration** | Manual JSON edits, no shared UI, and no way to coordinate with Antigravity or Codex. | **1-Click `.mcpb` MCP Bundle** with the embedded 4-language **Hoshi Flow MCP App UI** running directly inside Claude Desktop. |

---

## Preview Screenshots

| Stateful Multi-Agent Workflows (DAG Pipeline) | Cross-Agent & AGY ↔ AGY Peer Bus |
| :---: | :---: |
| <img src="./docs/screenshots/console-workflows.png" alt="Hoshi Flow Multi-Agent DAG Workflow Console — Plan, Dev, Review, Test, and Finalize Tasks" width="100%" /> | <img src="./docs/screenshots/console-peer-bus.png" alt="Hoshi Flow Peer Bus — AGY to AGY, Claude Desktop, and Codex Messaging with One-Click Deliver to Chat" width="100%" /> |
| *Track task dependencies (`depends_on`), dispatch ready tasks with upstream context, and broadcast progress syncs.* | *Send messages or tasks to any `agy:<id>`, `codex:<id>`, `claude:desktop`, or `workflow:<id>`, and deliver replies straight into chat.* |

| Antigravity (AGY) Cross-Conversation Hub (Light + 繁體中文) | Multi-Agent Ecosystem, 4 Languages & Effort Defaults |
| :---: | :---: |
| <img src="./docs/screenshots/console-agy-peers.png" alt="Hoshi Flow AGY Conversations Tab — Direct AGY to AGY Peer Messaging and Unread Badges" width="100%" /> | <img src="./docs/screenshots/console-settings.png" alt="Hoshi Flow Settings — 4 Languages, Antigravity/Codex/Claude Desktop Status, and Model Reasoning Effort Defaults" width="100%" /> |
| *Inspect local AGY conversations, unread peer badges, inline AGY ↔ AGY peer messaging, and one-click Codex handoff.* | *Switch between EN / 繁體中文 / 简体中文 / 日本語, monitor AGY + Codex + Claude Desktop peers, and persist default reasoning effort per model.* |

---

## Antigravity (AGY) Cross-Conversation Messaging

Antigravity natively isolates each conversation thread. **Hoshi Flow fills this gap** so parallel Antigravity conversations (for example, a *Backend Architect* chat and a *Frontend UI* chat) can exchange messages, sync progress, and delegate subtasks **automatically** — with zero manual polling:

```mermaid
sequenceDiagram
  autonumber
  participant A as AGY Chat A (agy:20b00001)
  participant HF as Hoshi Flow MCP Server
  participant ST as Shared State (~/.hoshi-flow/state.json)
  participant HK as AGY Lifecycle Hook (hooks.json)
  participant B as AGY Chat B (agy:20b00002)

  A->>HF: send_peer_message(from="agy:20b00001", to="agy:20b00002", kind="task", ...)
  HF->>ST: Append PeerMessage #19 (status: queued) + register peers
  Note over B,HK: On Chat B's next PreInvocation (or guarded Stop if urgent/task)
  HK->>ST: Fast read-only check → atomic claim (delivered_hook)
  HK-->>B: Inject systemMessage + inline user_markdown notice (once-only)
  B->>HF: send_peer_message(from="agy:20b00002", to="agy:20b00001", kind="reply", ...)
  HF->>ST: Append PeerMessage #20 → wakes waiter or injects into Chat A
```

### How Automatic AGY Hook Delivery Works

When you install the Hoshi Flow Antigravity plugin, `hooks.json` registers three lightweight, fail-safe hooks powered by `dist/hoshi-flow-hook.mjs`:

1. **`SessionStart`** — Registers the new AGY conversation (`agy:<conversationId>`) in the shared peer registry, informs the agent of its own canonical peer ID, and injects any pre-queued messages.
2. **`PreInvocation`** — Performs a fast lock-free read check before each model invocation. If new peer messages arrived, it atomically claims them (`delivered_hook`) and injects both a structured `systemMessage` (with sender, workflow/task IDs, files, and reply syntax) and a concise inline `user_markdown` banner — guaranteed **at-most-once delivery**.
3. **`Stop` (Strictly Guarded)** — Only fires when `!continuationActive && terminationReason === "NO_TOOL_CALL"` and an urgent direct `task` / `blocker` / `high`-priority message arrived during the turn, allowing one automatic continuation without ever looping or fighting user cancellation.

### Concrete AGY ↔ AGY Example

In **AGY Chat A** (`agy:20b00001`):

```json
{
  "tool": "send_peer_message",
  "arguments": {
    "from_session": "agy:20b00001-0000-4000-8000-000000000001",
    "to": "agy:20b00002-0000-4000-8000-000000000002",
    "kind": "task",
    "priority": "high",
    "title": "Wire /auth/callback to finalized PKCE token endpoint",
    "message": "Backend PKCE endpoint is complete. Please update the frontend callback handler and reply once UI tests pass.",
    "files": ["src/auth/pkce.ts", "openapi/auth.yaml"]
  }
}
```

**AGY Chat B** automatically receives `#19` via its lifecycle hook (or can explicitly wait via `get_peer_messages(session_ref="agy:20b00002", wait_seconds=30)`), completes the frontend wiring, and replies directly back to `agy:20b00001`.

---

## Cross-Agent Workflow Orchestration

Hoshi Flow connects **Antigravity (AGY)**, **OpenAI Codex (App Server & Desktop/CLI)**, and **Claude Desktop** around one shared **Peer Bus** and **Stateful DAG Workflow Engine**:

```mermaid
flowchart LR
  subgraph AGY["Antigravity (AGY / Gemini)"]
    AGY1["AGY Chat A<br/>(Orchestrator)"]
    AGY2["AGY Chat B<br/>(Sibling Worker)"]
  end

  subgraph CLAUDE["Claude Desktop"]
    CD["Claude Desktop<br/>(claude:desktop + MCP App UI)"]
  end

  subgraph HUB["Hoshi Flow Local Hub (~/.hoshi-flow)"]
    BUS["Peer Bus + DAG Workflow Engine<br/>Loopback HTTP MCP (Bearer Auth)"]
  end

  subgraph CODEX["OpenAI Codex App Server"]
    DEV["Dev Role<br/>(workspace-write)"]
    REV["Review Role<br/>(read-only · xhigh)"]
    TST["Test Role<br/>(workspace-write)"]
  end

  AGY1 <-->|"stdio MCP + Hooks"| HUB
  AGY2 <-->|"Lifecycle Hooks"| HUB
  CD <-->|"MCPB (.mcpb) + MCP App UI"| HUB
  HUB <-->|"App Server JSON-RPC + dynamicTools"| DEV
  HUB <-->|"review/start + dynamicTools"| REV
  HUB <-->|"turn/start + turn/steer"| TST
```

### Unified Peer Addressing Cheat Sheet

| Target Address (`to`) | Destination | Delivery Behavior |
|---|---|---|
| `agy:<uuid or prefix>` | Existing Antigravity conversation | Queued → auto-injected via AGY lifecycle hooks (`SessionStart` / `PreInvocation` / `Stop`) |
| `codex:<uuid or prefix>` | Existing Codex thread | Live `turn/start` or automatic `turn/steer` if already running (`deliver_live=true`) |
| `dev` / `review` / `test` | Role-bound Codex channel | Auto-routes to bound role session or starts a new role session with preset sandbox & effort |
| `claude:desktop` / `claude:<id>` | Claude Desktop peer | Queued on Peer Bus → read/long-polled via `get_peer_messages` or viewed live in Claude's MCP App UI |
| `workflow:<wfId>` | Workflow broadcast channel | Delivered to all workflow participants and visible in the Workflows console |
| `broadcast` | All active peers | Delivered to every peer with independent per-recipient read tracking |
| `new:codex` / `new:agy` | Spawn fresh session | Starts a new Codex session immediately (or returns `launchPayload` for AGY) |

### Real Multi-Agent DAG Workflow Example

1. **Create a workflow** (built-in templates: `feature_dev`, `bugfix`, `parallel_review`, `custom`):
   ```json
   {
     "tool": "create_workflow",
     "arguments": {
       "title": "Ship OAuth2 PKCE Auth Flow",
       "goal": "Plan in Claude Desktop, implement in Codex Dev, audit in Codex Review + Test, and sync frontend AGY chat.",
       "template": "feature_dev",
       "owner": "agy:20b00001",
       "cwd": "/workspace/acme-auth-service"
     }
   }
   ```
2. **Dispatch ready tasks** — `dispatch_workflow_task` verifies all `depends_on` tasks are `done`, automatically bundles upstream summaries & modified files, and dispatches to the target agent (with optional `model` like `6astra` and `effort` like `xhigh`).
3. **Auto-sync & unblock downstream tasks** — when Codex Dev calls `update_workflow_task(workflow_id="wf_...", task_id="implement", status="done", result_summary="...", files=[...])`, Hoshi Flow:
   - Broadcasts progress to `workflow:<wfId>`
   - Alerts the workflow `owner` directly
   - Sends high-priority unblock notifications to assignees of newly ready downstream tasks (`review` and `test`)!

---

## Quick Installation

Prebuilt, checksum-verified plugin bundles for all three clients are published automatically on [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).

### 1. Claude Desktop (1-Click `.mcpb` Bundle)

1. Download **`hoshi-flow-vX.Y.Z-claude-desktop.mcpb`** from [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).
2. Double-click the `.mcpb` file (or open **Claude Desktop → Settings → Extensions → Install**) to install in one click.
3. Optional: customize **Claude Peer ID** (defaults to `claude:desktop`) or leave **Shared Data Directory** blank to share `~/.hoshi-flow` seamlessly with Antigravity and Codex.
4. Ask Claude: *"Open the Hoshi Flow console"* (`open_bridge_panel`) to launch the interactive 4-language MCP App UI directly inside Claude Desktop!

<details>
<summary>Alternative: Manual <code>claude_desktop_config.json</code> configuration</summary>

Add to `%APPDATA%\Claude\claude_desktop_config.json` (Windows) or `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS):

```json
{
  "mcpServers": {
    "hoshi_flow": {
      "command": "node",
      "args": ["/path/to/hoshi-flow/dist/hoshi-flow-claude-mcp.mjs"],
      "env": {
        "HOSHI_FLOW_APP_HTML": "/path/to/hoshi-flow/dist/ui/app.html",
        "HOSHI_FLOW_PEER_ID": "claude:desktop"
      }
    }
  }
}
```
</details>

### 2. Antigravity (AGY / Gemini)

1. Download **`hoshi-flow-vX.Y.Z-antigravity-plugin.zip`** from [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).
2. Extract the `hoshi-flow/` directory into `~/.gemini/config/plugins/hoshi-flow/`.
3. Enable **Hoshi Flow** in Antigravity Plugins Manager (includes the MCP App console, 5 eager core tools, and `hooks.json` for automatic AGY ↔ AGY delivery).

### 3. OpenAI Codex (Desktop & CLI)

1. Download **`hoshi-flow-vX.Y.Z-codex-plugin.zip`** from [GitHub Releases](https://github.com/hoshimoe/hoshi-flow/releases).
2. Extract and run:
   ```bash
   node install-codex-plugin.mjs
   ```
   This registers the local marketplace plugin `hoshi-flow@hoshimoe-local` with full live HTTP forwarding and offline queue fallback.

### 4. Build & Install All Three Plugins from Source (`hoshi-build` / `npm`)

Requires **Node.js 22+**. This repository integrates with [`hoshi-build`](./.hoshi-build.yaml):

```bash
git clone https://github.com/hoshimoe/hoshi-flow.git
cd hoshi-flow

# Using hoshi-build:
hoshi setup                    # Install dependencies (npm ci)
hoshi test                     # Full check & verification (typecheck, build, test)
hoshi run install-plugins      # Install Antigravity, Codex, and Claude Desktop plugins
hoshi run package-plugins      # Package release/*.zip, release/*.mcpb & SHA256SUMS.txt
hoshi run smoke                # Run live end-to-end Codex App Server smoke test

# Or directly via npm:
npm ci && npm run typecheck && npm run build && npm test && npm run install:plugins
```

---

## MCP Tool Reference

### Role Channels & Reasoning Effort Precedence

Effort resolution order: **Per-call `effort`** → **Model default effort (`configure_model_defaults`)** → **Role default effort** → **Built-in preset**. Model shorthands are supported everywhere (`6astra` → `gpt-6-astra`, `6.2astra` → `gpt-6.2-astra`, `6.2sol` → `gpt-6.2-sol`).

| Role (`role`) | Default Model | Default Effort | Sandbox | Approval Policy |
|---|---|---|---|---|
| `dev` | `gpt-6.2-sol` | `high` | `workspace-write` | `on-request` + `auto_review` |
| `review` | `gpt-6.2-astra` | `xhigh` | `read-only` | `on-request` + `auto_review` |
| `test` | `gpt-6.2-sol` | `high` | `workspace-write` | `on-request` + `auto_review` |

### Available Tools Across Clients

| Category | Tools | AGY (`hoshi-flow_flow`) | Claude Desktop (`.mcpb`) | Codex (`dynamicTools` & Plugin) |
|---|---|:---:|:---:|:---:|
| **Peer Bus (AGY ↔ AGY · Cross-Agent)** | `send_peer_message`, `get_peer_messages` | Eager | Yes (live + standalone) | Yes (live + offline) |
| **Multi-Agent DAG Workflows** | `create_workflow`, `get_workflow`, `update_workflow_task`, `dispatch_workflow_task` | Yes | Yes (live + standalone) | Yes (live + offline) |
| **Interactive MCP App Console** | `open_bridge_panel`, `app_get_dashboard_state`, `app_get_session_transcript`, `app_set_ui_preferences` | `aux_pane` + `global` | Inline MCP App UI | — |
| **Codex Role Dispatch & Steering** | `list_sessions`, `send_message`, `get_reply`, `interrupt_session`, `bind_role_session` | Eager + full | Yes (via live hub) | `list_bridge_sessions` |
| **Cross-Session Handoff & Context** | `list_agy_conversations`, `get_session_context`, `handoff_session` | Yes | Yes (live + local AGY) | Yes (live + local AGY) |
| **Session Lifecycle & Effort Config** | `archive_session`, `unarchive_session`, `configure_model_defaults`, `respond_codex_request` | Yes | Yes | `archive_session`, `unarchive_session` |
| **Classic Codex → Orchestrator** | `notify_orchestrator`, `ask_orchestrator`, `pull_orchestrator_reply`, `get_bridge_inbox` | `get_bridge_inbox` | — | Yes (live + offline) |

---

## Release & Packaging Pipeline

Hoshi Flow ships with automated GitHub Actions CI and Release workflows:

- **Continuous Integration ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml))**: Runs on every push to `main` and pull request across **`ubuntu-latest`** and **`windows-latest`** (Node 22) — executing `typecheck`, `build`, `vitest`, `package:plugins`, SHA-256 verification, and uploading preview plugin artifacts.
- **Automated Plugin Releases ([`.github/workflows/release.yml`](./.github/workflows/release.yml))**: Triggered by pushing a semver tag (`v*.*.*`) or manually via `workflow_dispatch`:
  1. Verifies the git tag matches `package.json`.
  2. Builds all 5 self-contained bundles (`hoshi-flow-server.mjs`, `hoshi-flow-codex-mcp.mjs`, `hoshi-flow-claude-mcp.mjs`, `hoshi-flow-hook.mjs`, `ui/app.html`).
  3. Runs [`scripts/package-plugins.mjs`](./scripts/package-plugins.mjs) to produce deterministic archives with zero external dependencies:
     - `hoshi-flow-v<ver>-antigravity-plugin.zip`
     - `hoshi-flow-v<ver>-codex-plugin.zip`
     - `hoshi-flow-v<ver>-claude-desktop.mcpb`
     - `SHA256SUMS.txt`
  4. Publishes the GitHub Release with structured install instructions and verified checksums.

```bash
# Cut a new release:
git tag v0.4.0
git push origin v0.4.0
```

---

## Security & Privacy Architecture

- **Loopback-Only Reverse MCP**: The local Streamable HTTP MCP endpoint enforces strict loopback binding (`127.0.0.1`, `::1`, `localhost`) and rejects non-loopback hosts.
- **Per-Run Bearer Authentication**: Every startup generates a cryptographically random 48-hex Bearer token validated with `crypto.timingSafeEqual`; `runtime.json` is written atomically with `0600` permissions.
- **Zero Secret Persistence in Hooks**: Antigravity lifecycle hooks read/write only `~/.hoshi-flow/state.json`, never persist Antigravity CSRF tokens, and fail-safe to `{}` on any error.
- **Strict MCP App CSP**: The console HTML (`ui://hoshi-flow/app.html`) bundles all JS, CSS, and inline SVG icons locally with zero external network requests (`default-src 'none'`).
- **Automatic Codex Lock Release**: Idle Codex threads are unsubscribed via `thread/unsubscribe` with `thread_unload_delay_secs=1` so archiving never gets blocked by writer locks.

---

## Frequently Asked Questions

**How do I send messages between two Antigravity (AGY) conversations?**  
Call `list_agy_conversations` to obtain the target conversation's `agy:<id>`, then call `send_peer_message(from_session="agy:<self>", to="agy:<target>", title="...", message="...")` — or open the **AGY Chats** tab in the Hoshi Flow console and click **Peer Message**. Hoshi Flow's lifecycle hooks automatically deliver the message into the target AGY conversation on its next step.

**Can Claude Desktop communicate with Antigravity and Codex if Antigravity isn't open?**  
Yes. When Antigravity is running, Claude Desktop forwards live Codex dispatches and real-time events over the local authenticated loopback hub. When Antigravity is closed, Claude Desktop seamlessly falls back to the shared `~/.hoshi-flow/state.json` store and local AGY transcripts so Peer Bus messages (`claude ↔ agy`, `claude ↔ claude`), workflows, and the embedded MCP App console remain functional.

**How do I prevent infinite loops with Antigravity's `Stop` hook?**  
Hoshi Flow's `Stop` hook strictly checks `!continuationActive && terminationReason === "NO_TOOL_CALL"` and only continues once for direct high-priority / `task` / `blocker` messages. Normal messages wait passively for the next `PreInvocation`, and user cancellations (`USER_CANCELED`) or errors are never intercepted.

---

## License

[MIT](./LICENSE) © [hoshimoe](https://github.com/hoshimoe)
