import { CodexAppServerClient, CodexAuthChangedError } from "./appServerClient.js";
import { CodexSessionManager, type SendMessageResult } from "./sessionManager.js";
import { BridgeCore } from "../server/bridgeCore.js";
import { isCodexWriterLockError } from "../shared/codexRollout.js";
import { getRoleLabel, isSessionRole } from "../shared/roles.js";
import type { StateStore } from "../shared/stateStore.js";
import type {
  CodexWakeResult,
  PeerMessage,
  PeerMessageKind,
  ReasoningEffort,
  SandboxMode,
  SessionRole,
} from "../shared/types.js";

export interface OfflineCodexTarget {
  kind: "new_codex" | "codex_role" | "peer";
  canonical: string;
  sessionId?: string;
  role?: SessionRole;
  label: string;
}

export function parseOfflineCodexTarget(
  rawTo: string,
  store: StateStore,
): OfflineCodexTarget | null {
  const trimmed = rawTo.trim();
  const lower = trimmed.toLowerCase();

  if (lower === "new:codex") {
    return { kind: "new_codex", canonical: "new:codex", label: "New Codex" };
  }

  if (isSessionRole(lower)) {
    const boundId = store.getRoleBinding(lower);
    if (boundId) {
      return {
        kind: "peer",
        canonical: `codex:${boundId}`,
        sessionId: boundId,
        role: lower,
        label: `Codex ${getRoleLabel(lower)} (${boundId.slice(0, 8)})`,
      };
    }
    return {
      kind: "codex_role",
      canonical: `role:${lower}`,
      role: lower,
      label: `Codex ${getRoleLabel(lower)}`,
    };
  }

  if (/^codex:/i.test(trimmed)) {
    const suffix = trimmed.slice(6).trim();
    if (!suffix) return null;
    const role = store.getSessionRole(suffix);
    return {
      kind: "peer",
      canonical: `codex:${suffix}`,
      sessionId: suffix,
      role,
      label: role
        ? `Codex ${getRoleLabel(role)} (${suffix.slice(0, 8)})`
        : `codex:${suffix.slice(0, 8)}`,
    };
  }

  return null;
}

function buildOfflineCodexEnvelope(input: {
  from: string;
  fromLabel?: string;
  kind: PeerMessageKind;
  priority: "normal" | "high";
  title: string;
  message: string;
  workflowId?: string;
  taskId?: string;
  files?: string[];
  artifacts?: string[];
  replyToId?: string;
}): string {
  const lines = [
    `【Hoshi Flow Peer ${input.kind.toUpperCase()}${input.priority === "high" ? " / HIGH" : ""}】`,
    `From: ${input.from}${input.fromLabel ? ` (${input.fromLabel})` : ""}`,
    input.workflowId ? `Workflow: ${input.workflowId}${input.taskId ? ` / Task: ${input.taskId}` : ""}` : "",
    `Title: ${input.title}`,
    input.files?.length ? `Files: ${input.files.join(", ")}` : "",
    input.artifacts?.length ? `Artifacts: ${input.artifacts.join(", ")}` : "",
    input.replyToId ? `Reply-To: ${input.replyToId}` : "",
    "",
    input.message,
    "",
    "--- Hoshi Flow Callback ---",
    `- Send replies back to sender via send_peer_message(to="${input.from}", title="Re: ${input.title}", message="...", kind="reply").`,
  ];
  return lines.filter((line, idx) => line !== "" || idx >= 5).join("\n");
}

export class OfflineCodexWakeHelper {
  private manager: CodexSessionManager | null = null;
  private core: BridgeCore | null = null;
  private closed = false;

  constructor(
    private readonly store: StateStore,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly managerFactory?: () => CodexSessionManager,
  ) {}

  private getOrCreateManager(defaultCwd?: string): CodexSessionManager {
    if (!this.manager) {
      if (this.managerFactory) {
        this.manager = this.managerFactory();
      } else {
        const client = new CodexAppServerClient({
          binaryPath: this.env.HOSHI_FLOW_CODEX_BIN?.trim() || undefined,
        });
        this.manager = new CodexSessionManager(client, this.store, defaultCwd || process.cwd());
      }
      // Wire full BridgeCore dynamic tool delegate so offline-woken Codex threads can call
      // send_peer_message, get_peer_messages, list_claude_sessions, workflow tools, etc.
      this.core = new BridgeCore(this.manager, {
        env: this.env,
        defaultCwd: defaultCwd || process.cwd(),
      });
    }
    return this.manager;
  }

  public async tryDeliver(input: {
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
  }): Promise<{
    ok: true;
    mode: string;
    message: PeerMessage;
    delivery: "delivered_live" | "queued_for_codex";
    targetPeer: string;
    sendResult?: SendMessageResult;
    codexWake?: CodexWakeResult;
    deliveryHint: string;
  } | null> {
    const target = parseOfflineCodexTarget(input.to, this.store);
    if (!target) return null;

    const isSelf = target.kind === "peer" && input.from === target.canonical;
    const shouldTryLive =
      !this.closed &&
      input.deliverLive !== false &&
      (!isSelf || input.deliverLive === true) &&
      this.env.HOSHI_FLOW_DISABLE_CODEX_OFFLINE_WAKE !== "1";

    if (!shouldTryLive) {
      const msg = this.store.appendPeerMessage({
        from: input.from,
        fromLabel: input.fromLabel,
        to: target.canonical,
        toLabel: target.label,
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
        delivery: "queued_for_codex",
        targetPeer: target.canonical,
        deliveryHint: isSelf
          ? "Queued for Codex without self-wake."
          : "Queued for Codex (deliver_live=false or offline wake disabled).",
      };
    }

    try {
      const mgr = this.getOrCreateManager(input.cwd);
      const envelope = buildOfflineCodexEnvelope(input);
      const sendResult = await mgr.sendMessage({
        sessionId: target.kind === "peer" ? target.sessionId : undefined,
        role: target.role,
        mode: target.kind === "new_codex" ? "start" : "auto",
        message: envelope,
        cwd: input.cwd,
        model: input.model,
        effort: input.effort,
        sandbox: input.sandbox,
        name: target.kind === "new_codex" ? input.title.slice(0, 60) : undefined,
        handoffFrom: input.from,
        waitSeconds: input.waitSeconds ?? 0,
      });

      const canonicalTo = `codex:${sendResult.sessionId}`;
      this.store.upsertPeer({
        peerId: canonicalTo,
        platform: "codex",
        sessionId: sendResult.sessionId,
        shortId: sendResult.sessionId.slice(0, 8),
        role: sendResult.role,
        cwd: input.cwd,
        workflowIds: input.workflowId ? [input.workflowId] : undefined,
      });

      const msg = this.store.appendPeerMessage({
        from: input.from,
        fromLabel: input.fromLabel,
        to: canonicalTo,
        toLabel: target.label,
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
        deliveredTo: [canonicalTo],
      });

      const codexWake: CodexWakeResult = {
        woken: true,
        sessionId: sendResult.sessionId,
        method: "offline_app_server",
        action: sendResult.action,
      };
      return {
        ok: true,
        mode: "direct_codex_app_server",
        message: msg,
        delivery: "delivered_live",
        targetPeer: canonicalTo,
        sendResult,
        codexWake,
        deliveryHint: `Woke Codex session ${canonicalTo} directly via local Codex App Server (${sendResult.action}).`,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (err instanceof CodexAuthChangedError) throw err;
      const isWriterLock = isCodexWriterLockError(errMsg);
      const reason: CodexWakeResult["reason"] = /not found|ENOENT|cannot find codex/i.test(errMsg)
        ? "codex_binary_missing"
        : isWriterLock
          ? "active_writer_locked"
          : "rpc_error";
      const msg = this.store.appendPeerMessage({
        from: input.from,
        fromLabel: input.fromLabel,
        to: target.canonical,
        toLabel: target.label,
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
        deliveryStatus: "queued",
      });
      const codexWake: CodexWakeResult = {
        woken: false,
        sessionId: target.sessionId,
        method: "offline_app_server",
        reason,
        error: errMsg,
      };
      return {
        ok: true,
        mode: input.fallbackMode,
        message: msg,
        delivery: "queued_for_codex",
        targetPeer: target.canonical,
        codexWake,
        deliveryHint: isWriterLock
          ? `Queued for ${target.canonical}: currently locked by an active external writer (e.g. Codex Desktop). Readable via get_peer_messages or Codex lifecycle hooks.`
          : `Queued for Codex (offline App Server wake failed: ${errMsg}).`,
      };
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    const core = this.core;
    const mgr = this.manager;
    this.core = null;
    this.manager = null;
    core?.close();
    if (mgr) {
      await mgr.close().catch(() => undefined);
    }
  }
}
