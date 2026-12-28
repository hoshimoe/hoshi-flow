import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  readClaudeVersion,
  resolveClaudeBinary,
  resolveClaudeMcpScriptPath,
  type ClaudeBinaryInvocation,
} from "../shared/claudeBinary.js";
import {
  findClaudeTranscriptFile,
  resolveClaudeSessionCwd,
} from "../shared/claudeSessions.js";
import type { StateStore } from "../shared/stateStore.js";
import type {
  ClaudeWakeResult,
  PeerMessage,
  PeerMessageKind,
  ReasoningEffort,
  SandboxMode,
} from "../shared/types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CLAUDE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_CLAUDE_MAX_DURATION_MS = 60 * 60 * 1000;

function terminateChildTree(child: ChildProcess): void {
  if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // Fallback to direct kill below.
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore kill failure.
  }
  if (process.platform !== "win32") {
    const escalate = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore escalation failure.
      }
    }, 3000);
    escalate.unref();
  }
}

const HOSHI_FLOW_MCP_TOOLS = [
  "mcp__hoshi_flow__send_peer_message",
  "mcp__hoshi_flow__get_peer_messages",
  "mcp__hoshi_flow__get_session_context",
  "mcp__hoshi_flow__get_workflow",
  "mcp__hoshi_flow__update_workflow_task",
  "mcp__hoshi_flow__dispatch_workflow_task",
  "mcp__hoshi_flow__create_workflow",
  "mcp__hoshi_flow__list_sessions",
  "mcp__hoshi_flow__list_agy_conversations",
  "mcp__hoshi_flow__list_claude_sessions",
  "mcp__hoshi_flow__get_bridge_inbox",
  "mcp__hoshi_flow__handoff_session",
];

const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "LS", "WebSearch", "WebFetch"];
const WORKSPACE_WRITE_TOOLS = [
  ...READ_ONLY_TOOLS,
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "PowerShell",
];
const READ_ONLY_DISALLOWED_TOOLS = ["Edit", "Write", "NotebookEdit", "Bash", "PowerShell"];

export interface ClaudeAutoReplyPayload {
  fromSession: string;
  fromLabel?: string;
  to: string;
  title: string;
  message: string;
  kind: PeerMessageKind;
  priority: "normal" | "high";
  workflowId?: string;
  taskId?: string;
  replyToId: string;
}

export interface ClaudeWakeDispatchInput {
  targetPeer: string;
  sessionIdOverride?: string;
  forceNewSession?: boolean;
  message: PeerMessage;
  cwd?: string;
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  waitSeconds?: number;
}

interface ClaudeRunOutcome {
  ok: boolean;
  sessionId: string;
  replyText?: string;
  reason?: ClaudeWakeResult["reason"];
  error?: string;
  exitCode?: number | null;
}

export interface ClaudeManagerStatus {
  available: boolean;
  binary: string | null;
  version: string | null;
  source: ClaudeBinaryInvocation["source"] | null;
  activeSessions: string[];
}

function isExistingDir(p?: string): p is string {
  if (!p?.trim()) return false;
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function findGitRootUpwards(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      if (fs.existsSync(path.join(current, ".git"))) {
        return current;
      }
    } catch {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function computeCommonExistingDir(paths: string[]): string | null {
  const dirs: string[] = [];
  for (const raw of paths) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const resolved = path.resolve(trimmed);
      if (!fs.existsSync(resolved)) continue;
      const stat = fs.statSync(resolved);
      dirs.push(stat.isDirectory() ? resolved : path.dirname(resolved));
    } catch {
      // Ignore invalid paths.
    }
  }
  if (dirs.length === 0) return null;

  const splitDirs = dirs.map((d) => d.split(path.sep));
  const minLen = Math.min(...splitDirs.map((parts) => parts.length));
  const common: string[] = [];
  for (let i = 0; i < minLen; i += 1) {
    const seg = splitDirs[0][i];
    const match = splitDirs.every((parts) =>
      process.platform === "win32"
        ? parts[i].toLowerCase() === seg.toLowerCase()
        : parts[i] === seg,
    );
    if (!match) break;
    common.push(seg);
  }
  if (common.length === 0) return dirs[0];
  let joined = common.join(path.sep);
  if (process.platform === "win32" && /^[a-z]:$/i.test(joined)) {
    joined += path.sep;
  }
  return isExistingDir(joined) ? joined : dirs[0];
}

function isPathInsideDir(childPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function normalizeClaudeModel(model?: string): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  if (/^(claude-|opus|sonnet|haiku|fable)/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

export function normalizeClaudeEffort(effort?: ReasoningEffort): string | undefined {
  if (!effort) return undefined;
  switch (effort) {
    case "none":
    case "minimal":
      return "low";
    case "ultra":
      return "max";
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    default:
      return undefined;
  }
}

function isRealPeerAddress(addr: string): boolean {
  return addr.startsWith("agy:") || addr.startsWith("codex:") || addr.startsWith("claude:");
}

function parseClaudeJsonOutput(stdout: string): {
  text: string;
  isError: boolean;
  sessionId?: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { text: "", isError: false };
  }

  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const rawLine of candidates) {
    const line = rawLine.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as {
        type?: string;
        subtype?: string;
        is_error?: boolean;
        result?: unknown;
        error?: unknown;
        session_id?: string;
      };
      if (
        typeof parsed.result === "string" ||
        parsed.type === "result" ||
        typeof parsed.is_error === "boolean"
      ) {
        const text =
          typeof parsed.result === "string"
            ? parsed.result.trim()
            : typeof parsed.error === "string"
              ? parsed.error.trim()
              : "";
        return {
          text,
          isError: Boolean(parsed.is_error || parsed.subtype === "error_during_execution"),
          sessionId:
            typeof parsed.session_id === "string" && UUID_RE.test(parsed.session_id)
              ? parsed.session_id
              : undefined,
        };
      }
    } catch {
      // Try next line.
    }
  }

  return { text: trimmed, isError: false };
}

export function formatClaudePeerWakePrompt(
  msg: PeerMessage,
  opts: {
    sessionPeerId: string;
    requestedTargetPeer: string;
    effectiveCwd: string;
    requestedCwd?: string;
    sandbox?: SandboxMode;
  },
): string {
  const shortId = opts.sessionPeerId.replace(/^claude:/, "").slice(0, 8);
  const scope = msg.workflowId
    ? `workflow=${msg.workflowId}${msg.taskId ? ` task=${msg.taskId}` : ""}`
    : `to=${opts.requestedTargetPeer}`;

  const lines: string[] = [
    `[Hoshi Flow Auto-Wake] You were automatically woken as Claude peer "${opts.sessionPeerId}" (short: ${shortId}).`,
    `Incoming peer message #${msg.seq} [${msg.kind.toUpperCase()}${msg.priority === "high" ? "/HIGH" : ""}] from ${msg.from}${msg.fromLabel ? ` (${msg.fromLabel})` : ""} (${scope}):`,
    `Title: ${msg.title}`,
    "",
    msg.message,
  ];

  if (msg.files?.length) {
    lines.push("", `Files:\n${msg.files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (msg.artifacts?.length) {
    lines.push("", `Artifacts:\n${msg.artifacts.map((a) => `- ${a}`).join("\n")}`);
  }
  if (msg.replyToId) {
    lines.push("", `Reply-To Message ID: ${msg.replyToId}`);
  }
  if (
    opts.requestedCwd &&
    path.resolve(opts.requestedCwd).toLowerCase() !== path.resolve(opts.effectiveCwd).toLowerCase()
  ) {
    lines.push("", `Requested project/working directory: ${opts.requestedCwd}`);
  }
  if (opts.sandbox === "read-only") {
    lines.push("", "Constraint: This wake turn is running in read-only mode. Do NOT modify files.");
  }

  lines.push(
    "",
    "[Hoshi Flow Callback Instructions]",
    `- Address the request directly and thoroughly.`,
    `- When ready, reply to ${msg.from} using mcp__hoshi_flow__send_peer_message(from_session="${opts.sessionPeerId}", to="${msg.from}", kind="reply", reply_to_id="${msg.id}", title="Re: ${msg.title.replace(/"/g, "'")}", message="...").`,
    `- You may also mark this message read via mcp__hoshi_flow__get_peer_messages(session_ref="${opts.sessionPeerId}", ack_up_to_seq=${msg.seq}).`,
    `- If you finish without calling send_peer_message, Hoshi Flow will automatically forward your final text response back to ${msg.from}.`,
  );

  return lines.join("\n");
}

function buildSandboxArgs(sandbox?: SandboxMode): string[] {
  const mcpList = HOSHI_FLOW_MCP_TOOLS.join(",");
  if (sandbox === "read-only") {
    return [
      "--permission-mode",
      "dontAsk",
      "--disallowedTools",
      READ_ONLY_DISALLOWED_TOOLS.join(","),
      "--allowedTools",
      [...READ_ONLY_TOOLS, ...HOSHI_FLOW_MCP_TOOLS].join(","),
    ];
  }
  if (sandbox === "workspace-write") {
    return [
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      [...WORKSPACE_WRITE_TOOLS, ...HOSHI_FLOW_MCP_TOOLS].join(","),
    ];
  }
  if (sandbox === "danger-full-access") {
    return [
      "--permission-mode",
      "auto",
      "--allowedTools",
      [...WORKSPACE_WRITE_TOOLS, ...HOSHI_FLOW_MCP_TOOLS].join(","),
    ];
  }
  return ["--allowedTools", [...READ_ONLY_TOOLS, mcpList].join(",")];
}

export class ClaudeSessionManager {
  private readonly sessionQueues = new Map<string, Promise<void>>();
  private readonly activeChildren = new Map<string, ChildProcess>();
  private readonly knownSessions = new Set<string>();
  private cachedBinaryKey = "";
  private cachedVersion: string | null = null;
  private closed = false;

  constructor(
    private readonly store: StateStore,
    private readonly opts: {
      env?: NodeJS.ProcessEnv;
      defaultCwd?: string;
      onAutoReply?: (payload: ClaudeAutoReplyPayload) => Promise<void>;
    } = {},
  ) {}

  private get env(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  public get isBusy(): boolean {
    return this.sessionQueues.size > 0 || this.activeChildren.size > 0;
  }

  public getStatus(): ClaudeManagerStatus {
    const invocation = resolveClaudeBinary(this.env);
    if (!invocation) {
      return {
        available: false,
        binary: null,
        version: null,
        source: null,
        activeSessions: Array.from(this.activeChildren.keys()),
      };
    }

    const binDisplay =
      invocation.prefixArgs.length > 0
        ? `${invocation.command} ${invocation.prefixArgs.join(" ")}`
        : invocation.command;

    if (this.cachedBinaryKey !== binDisplay) {
      this.cachedBinaryKey = binDisplay;
      this.cachedVersion = readClaudeVersion(invocation, this.env);
    }

    return {
      available: true,
      binary: invocation.prefixArgs[0] ?? invocation.command,
      version: this.cachedVersion,
      source: invocation.source,
      activeSessions: Array.from(this.activeChildren.keys()),
    };
  }

  private inferCwd(explicitCwd: string | undefined, msg: PeerMessage): string {
    if (isExistingDir(explicitCwd)) {
      return path.resolve(explicitCwd);
    }

    const senderCwd = this.store.readState().peers[msg.from]?.cwd;
    const commonFileDir = msg.files?.length ? computeCommonExistingDir(msg.files) : null;

    if (commonFileDir) {
      if (isExistingDir(senderCwd) && isPathInsideDir(commonFileDir, senderCwd)) {
        return path.resolve(senderCwd);
      }
      const gitRoot = findGitRootUpwards(commonFileDir);
      if (gitRoot) return gitRoot;
      return commonFileDir;
    }

    if (isExistingDir(senderCwd)) {
      return path.resolve(senderCwd);
    }
    if (isExistingDir(this.opts.defaultCwd)) {
      return path.resolve(this.opts.defaultCwd);
    }
    return process.cwd();
  }

  private resolveTargetSession(input: ClaudeWakeDispatchInput): {
    sessionId: string;
    useResume: boolean;
    effectiveCwd: string;
    aliasKey?: string;
  } {
    const inferredCwd = this.inferCwd(input.cwd, input.message);

    // 1. Explicit new Claude session (`new:claude`).
    if (input.forceNewSession || input.targetPeer.trim().toLowerCase() === "new:claude") {
      return {
        sessionId: crypto.randomUUID(),
        useResume: false,
        effectiveCwd: inferredCwd,
      };
    }

    // 2. Direct UUID target (`claude:<uuid>` or pre-resolved `sessionIdOverride`).
    const rawId =
      input.sessionIdOverride?.trim() ||
      input.targetPeer.trim().replace(/^claude:/i, "").trim();
    if (UUID_RE.test(rawId)) {
      const existsOnDisk = Boolean(findClaudeTranscriptFile(rawId, this.env));
      const useResume = existsOnDisk || this.knownSessions.has(rawId);
      const recordedCwd = resolveClaudeSessionCwd(rawId, this.env, this.store);
      const effectiveCwd =
        useResume && isExistingDir(recordedCwd)
          ? path.resolve(recordedCwd)
          : inferredCwd;
      return {
        sessionId: rawId,
        useResume,
        effectiveCwd,
      };
    }

    // 3. Logical alias (`claude:desktop`, `claude`, `claude:<alias>`).
    const aliasKey =
      input.targetPeer.trim().toLowerCase() === "claude"
        ? "claude:desktop"
        : input.targetPeer.trim().toLowerCase();

    // If replying to an earlier peer message involving a concrete claude:<uuid>, resume that session.
    if (input.message.replyToId) {
      const prior = this.store.findPeerMessageById(input.message.replyToId);
      const candidates = [prior?.from, prior?.to];
      for (const cand of candidates) {
        if (!cand?.startsWith("claude:")) continue;
        const candId = cand.slice("claude:".length);
        if (UUID_RE.test(candId)) {
          const existsOnDisk = Boolean(findClaudeTranscriptFile(candId, this.env));
          const useResume = existsOnDisk || this.knownSessions.has(candId);
          const recordedCwd = resolveClaudeSessionCwd(candId, this.env, this.store);
          const effectiveCwd =
            useResume && isExistingDir(recordedCwd)
              ? path.resolve(recordedCwd)
              : inferredCwd;
          return {
            sessionId: candId,
            useResume,
            effectiveCwd,
            aliasKey,
          };
        }
      }
    }

    const existingBinding = this.store.getClaudeAliasBinding(aliasKey);
    const shouldStartFresh =
      input.message.kind === "task" ||
      input.message.kind === "handoff" ||
      !existingBinding ||
      !UUID_RE.test(existingBinding.sessionId);

    if (!shouldStartFresh && existingBinding) {
      const existsOnDisk = Boolean(findClaudeTranscriptFile(existingBinding.sessionId, this.env));
      const useResume = existsOnDisk || this.knownSessions.has(existingBinding.sessionId);
      const recordedCwd =
        resolveClaudeSessionCwd(existingBinding.sessionId, this.env, this.store) ??
        existingBinding.cwd;
      const effectiveCwd =
        useResume && isExistingDir(recordedCwd)
          ? path.resolve(recordedCwd)
          : inferredCwd;
      return {
        sessionId: existingBinding.sessionId,
        useResume,
        effectiveCwd,
        aliasKey,
      };
    }

    const freshId = crypto.randomUUID();
    this.store.setClaudeAliasBinding(aliasKey, freshId, inferredCwd);
    return {
      sessionId: freshId,
      useResume: false,
      effectiveCwd: inferredCwd,
      aliasKey,
    };
  }

  private writeTempMcpConfig(sessionId: string, title?: string): string | null {
    const mcpScript = resolveClaudeMcpScriptPath(this.env, this.store.dataDir);
    if (!mcpScript) return null;

    const dir = path.join(this.store.dataDir, "claude-wake-mcp");
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }

    const configPath = path.join(dir, `mcp-${sessionId}-${crypto.randomUUID().slice(0, 8)}.json`);
    const payload = {
      mcpServers: {
        hoshi_flow: {
          command: process.execPath,
          args: [mcpScript],
          env: {
            HOSHI_FLOW_DATA_DIR: this.store.dataDir,
            HOSHI_FLOW_PEER_ID: `claude:${sessionId}`,
            ...(title ? { HOSHI_FLOW_PEER_TITLE: title } : {}),
          },
        },
      },
    };
    try {
      fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      return configPath;
    } catch {
      return null;
    }
  }

  private hasClaudeAlreadySentReply(
    triggerMsg: PeerMessage,
    sessionPeerId: string,
    aliasKey?: string,
  ): boolean {
    const state = this.store.readState();
    const senderSet = new Set([sessionPeerId, triggerMsg.to]);
    if (aliasKey) senderSet.add(aliasKey);

    return state.peerMessages.some((m) => {
      if (m.seq <= triggerMsg.seq) return false;
      if (!senderSet.has(m.from)) return false;
      if (m.replyToId === triggerMsg.id) return true;
      if (m.to === triggerMsg.from) return true;
      if (triggerMsg.workflowId && m.workflowId === triggerMsg.workflowId) return true;
      return false;
    });
  }

  private shouldEmitAutoReply(triggerMsg: PeerMessage, sessionPeerId: string): boolean {
    if (!this.opts.onAutoReply) return false;
    if (!isRealPeerAddress(triggerMsg.from)) return false;
    if (triggerMsg.from === sessionPeerId || triggerMsg.from === triggerMsg.to) return false;
    // Prevent reply-to-reply infinite ping-pong unless explicitly requested.
    if (triggerMsg.kind === "reply" && triggerMsg.requiresReply !== true) {
      return false;
    }
    return true;
  }

  private async runClaudeProcess(
    invocation: ClaudeBinaryInvocation,
    params: {
      sessionId: string;
      useResume: boolean;
      effectiveCwd: string;
      aliasKey?: string;
      input: ClaudeWakeDispatchInput;
      model?: string;
      effort?: string;
      onSpawned?: (info: { ok: true; pid?: number } | { ok: false; error: string }) => void;
    },
  ): Promise<ClaudeRunOutcome> {
    const sessionPeerId = `claude:${params.sessionId}`;
    const shouldResume =
      params.useResume ||
      this.knownSessions.has(params.sessionId) ||
      Boolean(findClaudeTranscriptFile(params.sessionId, this.env));

    const tempMcpConfig = this.writeTempMcpConfig(params.sessionId, params.input.message.title);

    const cliArgs: string[] = [
      ...invocation.prefixArgs,
      "-p",
      "--output-format",
      "json",
      ...(shouldResume ? ["--resume", params.sessionId] : ["--session-id", params.sessionId]),
      ...(params.model ? ["--model", params.model] : []),
      ...(params.effort ? ["--effort", params.effort] : []),
      ...buildSandboxArgs(params.input.sandbox),
    ];

    if (tempMcpConfig) {
      cliArgs.push("--mcp-config", tempMcpConfig);
      if (this.env.HOSHI_FLOW_CLAUDE_STRICT_MCP === "1") {
        cliArgs.push("--strict-mcp-config");
      }
    }

    const promptText = formatClaudePeerWakePrompt(params.input.message, {
      sessionPeerId,
      requestedTargetPeer: params.input.targetPeer,
      effectiveCwd: params.effectiveCwd,
      requestedCwd: params.input.cwd,
      sandbox: params.input.sandbox,
    });

    const idleTimeoutRaw = Number.parseInt(
      this.env.HOSHI_FLOW_CLAUDE_IDLE_TIMEOUT_MS || this.env.HOSHI_FLOW_CLAUDE_TIMEOUT_MS || "",
      10,
    );
    const idleTimeoutMs =
      Number.isFinite(idleTimeoutRaw) && idleTimeoutRaw > 0
        ? idleTimeoutRaw
        : DEFAULT_CLAUDE_IDLE_TIMEOUT_MS;
    const maxDurationRaw = Number.parseInt(this.env.HOSHI_FLOW_CLAUDE_MAX_DURATION_MS || "", 10);
    const maxDurationMs =
      Number.isFinite(maxDurationRaw) && maxDurationRaw > 0
        ? Math.max(maxDurationRaw, idleTimeoutMs)
        : Math.max(DEFAULT_CLAUDE_MAX_DURATION_MS, idleTimeoutMs * 4);

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.env,
      HOSHI_FLOW_DATA_DIR: this.store.dataDir,
      HOSHI_FLOW_PEER_ID: sessionPeerId,
      HOSHI_FLOW_CLAUDE_WAKE_CHILD: "1",
    };
    delete childEnv.ANTIGRAVITY_CONVERSATION_ID;

    const cleanupTempConfig = () => {
      if (!tempMcpConfig) return;
      try {
        fs.unlinkSync(tempMcpConfig);
      } catch {
        // Ignore cleanup failure.
      }
    };

    return await new Promise<ClaudeRunOutcome>((resolve) => {
      let child: ChildProcess;
      let settled = false;
      let spawnNotified = false;
      let timeoutReason: "idle" | "max_duration" | null = null;
      const startedAt = Date.now();
      let lastActivityAt = startedAt;
      let trackedTranscriptPath = findClaudeTranscriptFile(params.sessionId, this.env)?.filePath ?? null;
      let lastTranscriptSize = -1;
      let lastTranscriptMtimeMs = -1;
      if (trackedTranscriptPath) {
        try {
          const st = fs.statSync(trackedTranscriptPath);
          lastTranscriptSize = st.size;
          lastTranscriptMtimeMs = st.mtimeMs;
        } catch {
          // Ignore transient stat failure.
        }
      }

      const notifySpawn = (info: { ok: true; pid?: number } | { ok: false; error: string }) => {
        if (spawnNotified) return;
        spawnNotified = true;
        params.onSpawned?.(info);
      };

      let watchdogTimer: NodeJS.Timeout | null = null;
      const clearWatchdog = () => {
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      };

      const finish = (outcome: ClaudeRunOutcome) => {
        if (settled) return;
        settled = true;
        clearWatchdog();
        cleanupTempConfig();
        this.activeChildren.delete(params.sessionId);
        resolve(outcome);
      };

      try {
        child = spawn(invocation.command, cliArgs, {
          cwd: params.effectiveCwd,
          env: childEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        notifySpawn({ ok: false, error: errMsg });
        finish({
          ok: false,
          sessionId: params.sessionId,
          reason: "spawn_error",
          error: errMsg,
        });
        return;
      }

      this.activeChildren.set(params.sessionId, child);
      let stdout = "";
      let stderr = "";

      const pollIntervalMs = Math.min(15_000, Math.max(50, Math.floor(idleTimeoutMs / 4)));
      const checkTranscriptActivity = () => {
        if (!trackedTranscriptPath) {
          trackedTranscriptPath = findClaudeTranscriptFile(params.sessionId, this.env)?.filePath ?? null;
        }
        if (!trackedTranscriptPath) return;
        try {
          const st = fs.statSync(trackedTranscriptPath);
          if (lastTranscriptSize < 0) {
            lastTranscriptSize = st.size;
            lastTranscriptMtimeMs = st.mtimeMs;
            if (st.size > 0) {
              lastActivityAt = Date.now();
            }
            return;
          }
          if (st.size !== lastTranscriptSize || st.mtimeMs > lastTranscriptMtimeMs) {
            lastTranscriptSize = st.size;
            lastTranscriptMtimeMs = st.mtimeMs;
            lastActivityAt = Date.now();
          }
        } catch {
          // Ignore transient transcript I/O error.
        }
      };

      watchdogTimer = setInterval(() => {
        if (settled || timeoutReason) return;
        checkTranscriptActivity();
        const now = Date.now();
        if (now - startedAt >= maxDurationMs) {
          timeoutReason = "max_duration";
          terminateChildTree(child);
        } else if (now - lastActivityAt >= idleTimeoutMs) {
          timeoutReason = "idle";
          terminateChildTree(child);
        }
      }, pollIntervalMs);
      watchdogTimer.unref();

      child.stdout?.on("data", (chunk: Buffer | string) => {
        lastActivityAt = Date.now();
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        lastActivityAt = Date.now();
        stderr += chunk.toString();
      });

      child.once("spawn", () => {
        lastActivityAt = Date.now();
        notifySpawn({ ok: true, pid: child.pid });
        try {
          child.stdin?.end(promptText, "utf8");
        } catch {
          // Ignore stdin close race.
        }
      });

      child.once("error", (err) => {
        clearWatchdog();
        const errMsg = err instanceof Error ? err.message : String(err);
        notifySpawn({ ok: false, error: errMsg });
        finish({
          ok: false,
          sessionId: params.sessionId,
          reason: "spawn_error",
          error: errMsg,
        });
      });

      child.once("close", (code) => {
        clearWatchdog();
        const parsed = parseClaudeJsonOutput(stdout);
        const effectiveSessionId = parsed.sessionId ?? params.sessionId;

        if (code === 0 && !parsed.isError) {
          this.knownSessions.add(params.sessionId);
          this.knownSessions.add(effectiveSessionId);
          if (params.aliasKey) {
            this.store.setClaudeAliasBinding(params.aliasKey, effectiveSessionId, params.effectiveCwd);
          }
          notifySpawn({ ok: true, pid: child.pid });
          finish({
            ok: true,
            sessionId: effectiveSessionId,
            replyText: parsed.text || undefined,
            exitCode: code,
          });
          return;
        }

        const totalSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const errDetail =
          timeoutReason === "idle"
            ? `Claude wake timed out after ${Math.round(idleTimeoutMs / 1000)}s of inactivity (total ${totalSec}s).`
            : timeoutReason === "max_duration"
              ? `Claude wake reached maximum duration limit (${Math.round(maxDurationMs / 1000)}s) while still active.`
              : parsed.text || stderr.trim() || `Claude CLI exited with code ${code ?? "null"}.`;
        notifySpawn({ ok: false, error: errDetail });
        finish({
          ok: false,
          sessionId: effectiveSessionId,
          reason: "cli_error",
          error: errDetail,
          exitCode: code,
        });
      });
    });
  }

  public async wakeOrDispatch(input: ClaudeWakeDispatchInput): Promise<ClaudeWakeResult> {
    if (this.closed) {
      return {
        woken: false,
        peerId: input.targetPeer,
        reason: "spawn_error",
        error: "ClaudeSessionManager is closed.",
      };
    }

    const invocation = resolveClaudeBinary(this.env);
    if (!invocation) {
      return {
        woken: false,
        peerId: input.targetPeer,
        reason: "claude_binary_missing",
        error:
          "Claude CLI executable not found (checked HOSHI_FLOW_CLAUDE_BIN, PATH, Claude Desktop bundled claude-code, and ~/.local/bin).",
      };
    }

    const resolved = this.resolveTargetSession(input);
    const sessionPeerId = `claude:${resolved.sessionId}`;
    const model = normalizeClaudeModel(input.model);
    const effort = normalizeClaudeEffort(input.effort);

    // Register concrete Claude session peer immediately so peer listings/context see it right away.
    this.store.upsertPeer({
      peerId: sessionPeerId,
      platform: "claude",
      sessionId: resolved.sessionId,
      shortId: resolved.sessionId.slice(0, 8),
      title: input.message.title ? input.message.title.slice(0, 80) : undefined,
      cwd: resolved.effectiveCwd,
      workflowIds: input.message.workflowId ? [input.message.workflowId] : undefined,
    });
    if (resolved.aliasKey) {
      this.store.setClaudeAliasBinding(resolved.aliasKey, resolved.sessionId, resolved.effectiveCwd);
      this.store.upsertPeer({
        peerId: resolved.aliasKey,
        platform: "claude",
        sessionId: resolved.aliasKey.replace(/^claude:/, ""),
        shortId: resolved.aliasKey.replace(/^claude:/, "").slice(0, 8),
        cwd: resolved.effectiveCwd,
        workflowIds: input.message.workflowId ? [input.message.workflowId] : undefined,
      });
    }

    const prevQueue = this.sessionQueues.get(resolved.sessionId);
    const queuedBehindActiveTurn = Boolean(prevQueue);

    let resolveSpawnCheck!: (
      info: { ok: true; pid?: number } | { ok: false; error: string },
    ) => void;
    const spawnCheckPromise = new Promise<
      { ok: true; pid?: number } | { ok: false; error: string }
    >((res) => {
      resolveSpawnCheck = res;
    });

    const executeRun = async (): Promise<ClaudeRunOutcome> => {
      const outcome = await this.runClaudeProcess(invocation, {
        sessionId: resolved.sessionId,
        useResume: resolved.useResume,
        effectiveCwd: resolved.effectiveCwd,
        aliasKey: resolved.aliasKey,
        input,
        model,
        effort,
        onSpawned: resolveSpawnCheck,
      });

      // After run completes, auto-reply back to sender if Claude did not already call send_peer_message.
      if (
        !this.closed &&
        this.shouldEmitAutoReply(input.message, sessionPeerId) &&
        !this.hasClaudeAlreadySentReply(input.message, sessionPeerId, resolved.aliasKey)
      ) {
        try {
          if (outcome.ok && outcome.replyText) {
            await this.opts.onAutoReply?.({
              fromSession: `claude:${outcome.sessionId}`,
              fromLabel: resolved.aliasKey ? `${resolved.aliasKey} (${outcome.sessionId.slice(0, 8)})` : undefined,
              to: input.message.from,
              title: `Re: ${input.message.title}`,
              message: outcome.replyText,
              kind: "reply",
              priority: input.message.priority,
              workflowId: input.message.workflowId,
              taskId: input.message.taskId,
              replyToId: input.message.id,
            });
          } else if (!outcome.ok) {
            await this.opts.onAutoReply?.({
              fromSession: `claude:${outcome.sessionId}`,
              fromLabel: resolved.aliasKey ? `${resolved.aliasKey} (${outcome.sessionId.slice(0, 8)})` : undefined,
              to: input.message.from,
              title: `Claude wake failed: ${input.message.title}`,
              message: outcome.error || "Claude wake process exited with an error.",
              kind: "blocker",
              priority: "high",
              workflowId: input.message.workflowId,
              taskId: input.message.taskId,
              replyToId: input.message.id,
            });
          }
        } catch {
          // Auto-reply must never throw unhandled rejection.
        }
      }

      return outcome;
    };

    const runPromise: Promise<ClaudeRunOutcome> = prevQueue
      ? prevQueue.catch(() => undefined).then(() => executeRun())
      : executeRun();

    const tail = runPromise.then(
      () => undefined,
      () => undefined,
    );
    this.sessionQueues.set(resolved.sessionId, tail);
    void tail.finally(() => {
      if (this.sessionQueues.get(resolved.sessionId) === tail) {
        this.sessionQueues.delete(resolved.sessionId);
      }
    });

    const waitMs =
      typeof input.waitSeconds === "number" && input.waitSeconds > 0
        ? Math.min(input.waitSeconds, 300) * 1000
        : 0;

    if (waitMs > 0) {
      const winner = await Promise.race([
        runPromise.then((outcome) => ({ kind: "done" as const, outcome })),
        new Promise<{ kind: "timeout" }>((res) => {
          const t = setTimeout(() => res({ kind: "timeout" }), waitMs);
          t.unref();
        }),
      ]);

      if (winner.kind === "done") {
        const { outcome } = winner;
        if (outcome.ok) {
          return {
            woken: true,
            peerId: `claude:${outcome.sessionId}`,
            sessionId: outcome.sessionId,
            method: "claude_cli",
            resumed: resolved.useResume,
            queuedBehindActiveTurn,
            cwd: resolved.effectiveCwd,
            model,
            effort: effort as ReasoningEffort | undefined,
            status: "completed",
            replyText: outcome.replyText,
          };
        }
        return {
          woken: false,
          peerId: `claude:${outcome.sessionId}`,
          sessionId: outcome.sessionId,
          method: "claude_cli",
          resumed: resolved.useResume,
          queuedBehindActiveTurn,
          cwd: resolved.effectiveCwd,
          model,
          effort: effort as ReasoningEffort | undefined,
          status: "failed",
          reason: outcome.reason ?? "cli_error",
          error: outcome.error,
        };
      }

      return {
        woken: true,
        peerId: sessionPeerId,
        sessionId: resolved.sessionId,
        method: "claude_cli",
        resumed: resolved.useResume,
        queuedBehindActiveTurn,
        pid: this.activeChildren.get(resolved.sessionId)?.pid,
        cwd: resolved.effectiveCwd,
        model,
        effort: effort as ReasoningEffort | undefined,
        status: "inProgress",
      };
    }

    // Non-blocking mode: if queued behind an already-running Claude turn for this session, return immediately.
    if (queuedBehindActiveTurn) {
      return {
        woken: true,
        peerId: sessionPeerId,
        sessionId: resolved.sessionId,
        method: "claude_cli",
        resumed: true,
        queuedBehindActiveTurn: true,
        pid: this.activeChildren.get(resolved.sessionId)?.pid,
        cwd: resolved.effectiveCwd,
        model,
        effort: effort as ReasoningEffort | undefined,
        status: "queued",
      };
    }

    // Wait briefly for OS spawn (typically <25ms) so ENOENT/spawn errors fail fast and roll back to queued.
    const spawnResult = await Promise.race([
      spawnCheckPromise,
      new Promise<{ ok: true; pid?: number }>((res) => {
        const t = setTimeout(
          () => res({ ok: true, pid: this.activeChildren.get(resolved.sessionId)?.pid }),
          2000,
        );
        t.unref();
      }),
    ]);

    if (!spawnResult.ok) {
      return {
        woken: false,
        peerId: sessionPeerId,
        sessionId: resolved.sessionId,
        method: "claude_cli",
        resumed: resolved.useResume,
        cwd: resolved.effectiveCwd,
        model,
        effort: effort as ReasoningEffort | undefined,
        status: "failed",
        reason: "spawn_error",
        error: spawnResult.error,
      };
    }

    return {
      woken: true,
      peerId: sessionPeerId,
      sessionId: resolved.sessionId,
      method: "claude_cli",
      resumed: resolved.useResume,
      queuedBehindActiveTurn: false,
      pid: spawnResult.pid,
      cwd: resolved.effectiveCwd,
      model,
      effort: effort as ReasoningEffort | undefined,
      status: "inProgress",
    };
  }

  public interrupt(sessionId: string): boolean {
    const cleaned = sessionId.trim().replace(/^claude:/i, "");
    const child = this.activeChildren.get(cleaned);
    if (!child) return false;
    try {
      child.kill("SIGTERM");
      return true;
    } catch {
      return false;
    }
  }

  public close(): void {
    this.closed = true;
    for (const child of this.activeChildren.values()) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error.
      }
    }
    this.activeChildren.clear();
    this.sessionQueues.clear();
  }
}

export async function tryDeliverOfflineClaudePeerMessage(
  store: StateStore,
  input: {
    from: string;
    fromLabel?: string;
    to: string;
    title: string;
    message: string;
    kind: PeerMessageKind;
    priority: "normal" | "high";
    workflowId?: string;
    taskId?: string;
    files?: string[];
    artifacts?: string[];
    replyToId?: string;
    requiresReply?: boolean;
    deliverLive?: boolean;
    cwd?: string;
    model?: string;
    effort?: ReasoningEffort;
    sandbox?: SandboxMode;
    waitSeconds?: number;
    fallbackMode: string;
  },
  opts: {
    env?: NodeJS.ProcessEnv;
    manager?: ClaudeSessionManager;
    onAutoReply?: (payload: ClaudeAutoReplyPayload) => Promise<void>;
  } = {},
): Promise<{
  ok: true;
  mode: string;
  message: PeerMessage;
  delivery: "delivered_live" | "queued_for_claude";
  targetPeer: string;
  claudeWake?: ClaudeWakeResult;
  deliveryHint: string;
}> {
  const env = opts.env ?? process.env;
  const trimmedTo = input.to.trim();
  const isNew = trimmedTo.toLowerCase() === "new:claude";
  const normalizedTarget = isNew
    ? "new:claude"
    : trimmedTo.toLowerCase() === "claude"
      ? "claude:desktop"
      : trimmedTo.toLowerCase().startsWith("claude:")
        ? trimmedTo
        : `claude:${trimmedTo}`;

  const isSelf = !isNew && input.from === normalizedTarget;
  if (input.deliverLive === false || isSelf) {
    const msg = store.appendPeerMessage({
      from: input.from,
      fromLabel: input.fromLabel,
      to: normalizedTarget,
      kind: input.kind,
      priority: input.priority,
      title: input.title,
      message: input.message,
      workflowId: input.workflowId,
      taskId: input.taskId,
      files: input.files,
      artifacts: input.artifacts,
      replyToId: input.replyToId,
      requiresReply: input.requiresReply,
      noAutoWake: input.deliverLive === false,
      deliveryStatus: "queued",
    });
    return {
      ok: true,
      mode: input.fallbackMode,
      message: msg,
      delivery: "queued_for_claude",
      targetPeer: normalizedTarget,
      deliveryHint: isSelf
        ? "Queued without self-wake."
        : "Queued for Claude (deliver_live=false).",
    };
  }

  const optimistic = store.appendPeerMessage({
    from: input.from,
    fromLabel: input.fromLabel,
    to: normalizedTarget,
    kind: input.kind,
    priority: input.priority,
    title: input.title,
    message: input.message,
    workflowId: input.workflowId,
    taskId: input.taskId,
    files: input.files,
    artifacts: input.artifacts,
    replyToId: input.replyToId,
    requiresReply: input.requiresReply,
    deliveryStatus: "delivered_live",
    deliveredTo: [normalizedTarget],
  });

  const manager =
    opts.manager ??
    new ClaudeSessionManager(store, {
      env,
      defaultCwd: input.cwd,
      onAutoReply: opts.onAutoReply,
    });

  const claudeWake = await manager.wakeOrDispatch({
    targetPeer: normalizedTarget,
    forceNewSession: isNew,
    message: optimistic,
    cwd: input.cwd,
    model: input.model,
    effort: input.effort,
    sandbox: input.sandbox,
    waitSeconds: input.waitSeconds,
  });

  if (claudeWake.woken) {
    const resolvedTarget = claudeWake.peerId || normalizedTarget;
    if (resolvedTarget !== normalizedTarget) {
      store.updatePeerMessageDelivery(optimistic.id, {
        deliveryStatus: "delivered_live",
        deliveredTo: Array.from(new Set([normalizedTarget, resolvedTarget])),
      });
    }
    return {
      ok: true,
      mode: "direct_claude_cli",
      message: optimistic,
      delivery: "delivered_live",
      targetPeer: resolvedTarget,
      claudeWake,
      deliveryHint: claudeWake.replyText
        ? `Woke Claude session ${resolvedTarget} via ${claudeWake.method ?? "claude_cli"} and received reply.`
        : `Woke Claude session ${resolvedTarget} via ${claudeWake.method ?? "claude_cli"} (${claudeWake.resumed ? "resumed" : "started"}).`,
    };
  }

  const reverted =
    store.updatePeerMessageDelivery(optimistic.id, {
      deliveryStatus: "queued",
      deliveredTo: null,
      deliveredAt: null,
    }) ?? {
      ...optimistic,
      deliveryStatus: "queued" as const,
      deliveredTo: undefined,
      deliveredAt: undefined,
    };

  return {
    ok: true,
    mode: input.fallbackMode,
    message: reverted,
    delivery: "queued_for_claude",
    targetPeer: normalizedTarget,
    claudeWake,
    deliveryHint: `Queued for Claude (live wake failed: ${claudeWake.error ?? claudeWake.reason ?? "unknown"}).`,
  };
}
