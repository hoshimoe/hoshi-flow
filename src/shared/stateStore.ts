import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BridgeMessage,
  BridgeMessageDirection,
  BridgeMessageKind,
  BridgeMessageSource,
  BridgeStateFile,
  PeerDeliveryStatus,
  PeerMessage,
  PeerMessageKind,
  PendingRequest,
  ReasoningEffort,
  RegisteredPeer,
  RoleDefaultOverride,
  RuntimeEndpointInfo,
  SandboxMode,
  SessionRole,
  UiLocale,
  WorkflowRun,
} from "./types.js";
import { normalizeModelAlias } from "./roles.js";

const MAX_INBOX_MESSAGES = 500;
const MAX_PEER_MESSAGES = 600;
const MAX_PENDING_QUESTIONS = 200;
const MAX_PEERS = 200;
const LOCK_STALE_MS = 15_000;
const LOCK_RETRY_MS = 15;
const LOCK_TIMEOUT_MS = 3_000;

export function resolveSharedDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.HOSHI_FLOW_DATA_DIR?.trim() || env.CODEX_BRIDGE_DATA_DIR?.trim();
  if (configured && !configured.includes("${user_config.")) return configured;
  return path.join(os.homedir(), ".hoshi-flow");
}

function defaultState(): BridgeStateFile {
  return {
    version: 1,
    nextSeq: 1,
    nextPeerSeq: 1,
    roleBindings: {},
    sessionRoles: {},
    inbox: [],
    pendingQuestions: {},
    modelDefaultEfforts: {},
    roleDefaults: {},
    peers: {},
    peerMessages: [],
    workflows: {},
  };
}

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const content = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });

  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }

  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // Best-effort cleanup of temp file.
  }
  throw lastErr;
}

export interface AddMessageInput {
  direction: BridgeMessageDirection;
  source: BridgeMessageSource;
  fromSessionId?: string;
  role?: SessionRole;
  kind: BridgeMessageKind;
  title: string;
  message: string;
  files?: string[];
  suggestedNextAction?: string;
  requestId?: string;
}

export interface AddPeerMessageInput {
  from: string;
  fromLabel?: string;
  to: string;
  toLabel?: string;
  kind: PeerMessageKind;
  priority?: "normal" | "high";
  title: string;
  message: string;
  workflowId?: string;
  taskId?: string;
  files?: string[];
  artifacts?: string[];
  replyToId?: string;
  requiresReply?: boolean;
  deliveryStatus?: PeerDeliveryStatus;
  deliveredTo?: string[];
}

export class StateStore {
  public readonly dataDir: string;
  private readonly statePath: string;
  private readonly runtimePath: string;
  private readonly lockPath: string;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ?? resolveSharedDataDir();
    this.statePath = path.join(this.dataDir, "state.json");
    this.runtimePath = path.join(this.dataDir, "runtime.json");
    this.lockPath = path.join(this.dataDir, "state.lock");
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  private withLock<T>(fn: () => T): T {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let acquired = false;

    while (Date.now() < deadline) {
      try {
        fs.mkdirSync(this.lockPath);
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          fs.mkdirSync(this.dataDir, { recursive: true });
          continue;
        }
        // Check for stale lock directory left behind by a crashed process.
        try {
          const stat = fs.statSync(this.lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.rmSync(this.lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        sleepSync(LOCK_RETRY_MS);
      }
    }

    if (!acquired) {
      // Fall back to reclaiming stale lock rather than deadlocking indefinitely.
      fs.rmSync(this.lockPath, { recursive: true, force: true });
      fs.mkdirSync(this.lockPath, { recursive: true });
    }

    try {
      return fn();
    } finally {
      try {
        fs.rmSync(this.lockPath, { recursive: true, force: true });
      } catch {
        // Ignore cleanup race.
      }
    }
  }

  public readState(): BridgeStateFile {
    try {
      if (!fs.existsSync(this.statePath)) {
        return defaultState();
      }
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BridgeStateFile>;
      return {
        version: 1,
        nextSeq: typeof parsed.nextSeq === "number" && parsed.nextSeq >= 1 ? parsed.nextSeq : 1,
        nextPeerSeq:
          typeof parsed.nextPeerSeq === "number" && parsed.nextPeerSeq >= 1
            ? parsed.nextPeerSeq
            : 1,
        roleBindings: parsed.roleBindings ?? {},
        sessionRoles: parsed.sessionRoles ?? {},
        inbox: Array.isArray(parsed.inbox) ? parsed.inbox : [],
        pendingQuestions: parsed.pendingQuestions ?? {},
        modelDefaultEfforts: parsed.modelDefaultEfforts ?? {},
        roleDefaults: parsed.roleDefaults ?? {},
        peers: parsed.peers ?? {},
        peerMessages: Array.isArray(parsed.peerMessages) ? parsed.peerMessages : [],
        workflows: parsed.workflows ?? {},
        uiLocale:
          parsed.uiLocale === "zh-TW" ||
          parsed.uiLocale === "zh-CN" ||
          parsed.uiLocale === "en" ||
          parsed.uiLocale === "ja"
            ? parsed.uiLocale
            : undefined,
      };
    } catch {
      return defaultState();
    }
  }

  public mutateState<T>(mutator: (state: BridgeStateFile) => T): T {
    return this.withLock(() => {
      const state = this.readState();
      const result = mutator(state);
      // Trim bounded structures before writing.
      if (state.inbox.length > MAX_INBOX_MESSAGES) {
        state.inbox = state.inbox.slice(-MAX_INBOX_MESSAGES);
      }
      if (state.peerMessages.length > MAX_PEER_MESSAGES) {
        state.peerMessages = state.peerMessages.slice(-MAX_PEER_MESSAGES);
      }
      const peerIds = Object.keys(state.peers);
      if (peerIds.length > MAX_PEERS) {
        const sortedPeers = peerIds
          .map((id) => state.peers[id])
          .sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt));
        for (const p of sortedPeers.slice(0, sortedPeers.length - MAX_PEERS)) {
          delete state.peers[p.peerId];
        }
      }
      const questionIds = Object.keys(state.pendingQuestions);
      if (questionIds.length > MAX_PENDING_QUESTIONS) {
        const sorted = questionIds
          .map((id) => state.pendingQuestions[id])
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const toDrop = sorted.slice(0, sorted.length - MAX_PENDING_QUESTIONS);
        for (const item of toDrop) {
          if (item.status !== "pending") {
            delete state.pendingQuestions[item.requestId];
          }
        }
      }
      atomicWriteJson(this.statePath, state);
      return result;
    });
  }

  public bindRole(role: SessionRole, sessionId: string | null, sandbox?: SandboxMode): void {
    this.mutateState((state) => {
      if (sessionId === null) {
        delete state.roleBindings[role];
        return;
      }
      state.roleBindings[role] = sessionId;
      state.sessionRoles[sessionId] = {
        ...state.sessionRoles[sessionId],
        role,
        sandbox: sandbox ?? state.sessionRoles[sessionId]?.sandbox,
        updatedAt: Date.now(),
      };
    });
  }

  public setSessionMeta(
    sessionId: string,
    patch: { role?: SessionRole; customName?: string; sandbox?: SandboxMode; handoffFrom?: string },
  ): void {
    this.mutateState((state) => {
      state.sessionRoles[sessionId] = {
        ...state.sessionRoles[sessionId],
        ...patch,
        updatedAt: Date.now(),
      };
    });
  }

  public unbindSessionFromAllRoles(sessionId: string): SessionRole[] {
    return this.mutateState((state) => {
      const unbound: SessionRole[] = [];
      for (const role of ["dev", "review", "test"] as SessionRole[]) {
        if (state.roleBindings[role] === sessionId) {
          delete state.roleBindings[role];
          unbound.push(role);
        }
      }
      return unbound;
    });
  }

  public setModelDefaultEffort(
    model: string,
    effort: ReasoningEffort | null,
  ): Record<string, ReasoningEffort> {
    const canonical = normalizeModelAlias(model) ?? model.trim();
    return this.mutateState((state) => {
      if (!canonical) return { ...state.modelDefaultEfforts };
      if (effort === null) {
        delete state.modelDefaultEfforts[canonical];
      } else {
        state.modelDefaultEfforts[canonical] = effort;
      }
      return { ...state.modelDefaultEfforts };
    });
  }

  public setRoleDefault(
    role: SessionRole,
    patch: {
      model?: string | null;
      effort?: ReasoningEffort | null;
      sandbox?: SandboxMode | null;
    },
  ): Partial<Record<SessionRole, RoleDefaultOverride>> {
    return this.mutateState((state) => {
      const current: RoleDefaultOverride = { ...(state.roleDefaults[role] ?? {}) };
      if (patch.model === null) {
        delete current.model;
      } else if (patch.model !== undefined) {
        current.model = normalizeModelAlias(patch.model) ?? patch.model;
      }
      if (patch.effort === null) {
        delete current.effort;
      } else if (patch.effort !== undefined) {
        current.effort = patch.effort;
      }
      if (patch.sandbox === null) {
        delete current.sandbox;
      } else if (patch.sandbox !== undefined) {
        current.sandbox = patch.sandbox;
      }
      if (Object.keys(current).length === 0) {
        delete state.roleDefaults[role];
      } else {
        state.roleDefaults[role] = current;
      }
      return { ...state.roleDefaults };
    });
  }

  public setUiLocale(locale: UiLocale | null): UiLocale | undefined {
    return this.mutateState((state) => {
      if (locale === null) {
        delete state.uiLocale;
        return undefined;
      }
      state.uiLocale = locale;
      return state.uiLocale;
    });
  }

  public getRoleBinding(role: SessionRole): string | undefined {
    return this.readState().roleBindings[role];
  }

  public getSessionRole(sessionId: string): SessionRole | undefined {
    const state = this.readState();
    const direct = state.sessionRoles[sessionId]?.role;
    if (direct) return direct;
    for (const [role, boundId] of Object.entries(state.roleBindings)) {
      if (boundId === sessionId) return role as SessionRole;
    }
    return undefined;
  }

  public appendMessage(input: AddMessageInput): BridgeMessage {
    return this.mutateState((state) => {
      const seq = state.nextSeq++;
      const message: BridgeMessage = {
        id: `msg_${crypto.randomUUID()}`,
        seq,
        createdAt: new Date().toISOString(),
        direction: input.direction,
        source: input.source,
        fromSessionId: input.fromSessionId,
        role: input.role,
        kind: input.kind,
        title: input.title,
        message: input.message,
        files: input.files,
        suggestedNextAction: input.suggestedNextAction,
        requestId: input.requestId,
        read: input.direction === "agy_to_codex",
      };
      state.inbox.push(message);
      return message;
    });
  }

  public listMessages(opts: {
    sinceSeq?: number;
    unreadOnly?: boolean;
    sessionId?: string;
    role?: SessionRole;
    limit?: number;
  } = {}): { messages: BridgeMessage[]; lastSeq: number } {
    const state = this.readState();
    let list = state.inbox;
    if (typeof opts.sinceSeq === "number") {
      list = list.filter((m) => m.seq > opts.sinceSeq!);
    }
    if (opts.unreadOnly) {
      list = list.filter((m) => !m.read);
    }
    if (opts.sessionId) {
      list = list.filter((m) => m.fromSessionId === opts.sessionId);
    }
    if (opts.role) {
      list = list.filter((m) => m.role === opts.role);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const sliced = list.slice(-limit);
    return {
      messages: sliced,
      lastSeq: state.nextSeq - 1,
    };
  }

  public markMessagesRead(upToSeq: number): number {
    return this.mutateState((state) => {
      let count = 0;
      for (const msg of state.inbox) {
        if (!msg.read && msg.seq <= upToSeq) {
          msg.read = true;
          count += 1;
        }
      }
      return count;
    });
  }

  public markSessionMessagesRead(sessionId: string, upToSeq?: number): number {
    const pre = this.readState();
    const hasUnread = pre.inbox.some(
      (m) =>
        !m.read &&
        m.fromSessionId === sessionId &&
        (upToSeq === undefined || m.seq <= upToSeq),
    );
    if (!hasUnread) return 0;

    return this.mutateState((state) => {
      let count = 0;
      for (const msg of state.inbox) {
        if (
          !msg.read &&
          msg.fromSessionId === sessionId &&
          (upToSeq === undefined || msg.seq <= upToSeq)
        ) {
          msg.read = true;
          count += 1;
        }
      }
      return count;
    });
  }

  public savePendingQuestion(req: PendingRequest): void {
    this.mutateState((state) => {
      state.pendingQuestions[req.requestId] = req;
    });
  }

  public expireStalePendingQuestions(maxAgeMs = 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    const pre = this.readState();
    const hasStale = Object.values(pre.pendingQuestions).some((q) => {
      if (q.status !== "pending") return false;
      const ts = Date.parse(q.createdAt);
      return Number.isFinite(ts) && ts < cutoff;
    });
    if (!hasStale) return 0;

    return this.mutateState((state) => {
      const now = new Date().toISOString();
      let count = 0;
      for (const q of Object.values(state.pendingQuestions)) {
        if (q.status !== "pending") continue;
        const ts = Date.parse(q.createdAt);
        if (Number.isFinite(ts) && ts < cutoff) {
          q.status = "timed_out";
          q.resolution = { dismissed: true, reason: "expired_stale" };
          q.resolvedAt = now;
          count += 1;
        }
      }
      return count;
    });
  }

  public dismissPendingQuestionsForSession(
    sessionId: string,
    reason = "session_archived",
  ): number {
    const pre = this.readState();
    const hasMatch = Object.values(pre.pendingQuestions).some(
      (q) => q.status === "pending" && q.sessionId === sessionId,
    );
    if (!hasMatch) return 0;

    return this.mutateState((state) => {
      const now = new Date().toISOString();
      let count = 0;
      for (const q of Object.values(state.pendingQuestions)) {
        if (q.status === "pending" && q.sessionId === sessionId) {
          q.status = "timed_out";
          q.resolution = { dismissed: true, reason };
          q.resolvedAt = now;
          count += 1;
        }
      }
      return count;
    });
  }

  public updatePendingQuestion(
    requestId: string,
    status: PendingRequest["status"],
    resolution?: Record<string, unknown>,
  ): PendingRequest | undefined {
    return this.mutateState((state) => {
      const existing = state.pendingQuestions[requestId];
      if (!existing) return undefined;
      existing.status = status;
      if (resolution !== undefined) {
        existing.resolution = resolution;
      }
      if (status === "resolved") {
        existing.resolvedAt = new Date().toISOString();
      }
      return { ...existing };
    });
  }

  public getPendingQuestion(requestId: string): PendingRequest | undefined {
    return this.readState().pendingQuestions[requestId];
  }

  public listPendingQuestions(onlyPending = true): PendingRequest[] {
    const all = Object.values(this.readState().pendingQuestions);
    return onlyPending ? all.filter((q) => q.status === "pending") : all;
  }

  // --- Peer registry, Peer Bus & Workflow Run persistence ---

  public upsertPeer(
    input: Omit<RegisteredPeer, "lastSeenAt"> & { lastSeenAt?: string },
  ): RegisteredPeer {
    return this.mutateState((state) => {
      const existing = state.peers[input.peerId];
      const mergedWorkflows = Array.from(
        new Set([...(existing?.workflowIds ?? []), ...(input.workflowIds ?? [])]),
      );
      const next: RegisteredPeer = {
        peerId: input.peerId,
        platform: input.platform,
        sessionId: input.sessionId,
        shortId: input.shortId || input.sessionId.slice(0, 8),
        title: input.title ?? existing?.title,
        role: input.role ?? existing?.role,
        cwd: input.cwd ?? existing?.cwd,
        workspacePaths: input.workspacePaths ?? existing?.workspacePaths,
        workflowIds: mergedWorkflows.length > 0 ? mergedWorkflows : undefined,
        lastSeenAt: input.lastSeenAt ?? new Date().toISOString(),
      };
      state.peers[input.peerId] = next;
      return next;
    });
  }

  public listPeers(): RegisteredPeer[] {
    return Object.values(this.readState().peers).sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt),
    );
  }

  private doesMessageMatchTarget(
    msg: PeerMessage,
    targetPeer: string,
    workflows: Record<string, WorkflowRun>,
  ): boolean {
    if (targetPeer === "all") return true;
    if (msg.to === targetPeer) return true;
    if (targetPeer.startsWith("workflow:")) {
      const wfId = targetPeer.slice("workflow:".length);
      return msg.to === targetPeer || msg.workflowId === wfId;
    }
    if (msg.to === "broadcast" && msg.from !== targetPeer) return true;
    if (msg.to.startsWith("workflow:") && msg.from !== targetPeer) {
      const wfId = msg.to.slice("workflow:".length);
      const wf = workflows[wfId];
      if (wf && (wf.owner === targetPeer || wf.participants.includes(targetPeer))) {
        return true;
      }
    }
    return false;
  }

  public appendPeerMessage(input: AddPeerMessageInput): PeerMessage {
    return this.mutateState((state) => {
      const seq = state.nextPeerSeq++;
      const now = new Date().toISOString();
      const status: PeerDeliveryStatus = input.deliveryStatus ?? "queued";
      const msg: PeerMessage = {
        id: `pmsg_${crypto.randomUUID()}`,
        seq,
        createdAt: now,
        from: input.from,
        fromLabel: input.fromLabel,
        to: input.to,
        toLabel: input.toLabel,
        kind: input.kind,
        priority: input.priority ?? "normal",
        title: input.title,
        message: input.message,
        workflowId: input.workflowId,
        taskId: input.taskId,
        files: input.files,
        artifacts: input.artifacts,
        replyToId: input.replyToId,
        requiresReply: input.requiresReply,
        deliveryStatus: status,
        deliveredAt: status === "delivered_live" || status === "delivered_hook" ? now : undefined,
        deliveredTo: input.deliveredTo ? [...input.deliveredTo] : undefined,
        readBy: [],
      };
      state.peerMessages.push(msg);
      return msg;
    });
  }

  public listPeerMessages(opts: {
    targetPeer?: string;
    fromPeer?: string;
    workflowId?: string;
    unreadOnly?: boolean;
    sinceSeq?: number;
    limit?: number;
  } = {}): { messages: PeerMessage[]; lastSeq: number } {
    const state = this.readState();
    let list = state.peerMessages;

    if (typeof opts.sinceSeq === "number") {
      list = list.filter((m) => m.seq > opts.sinceSeq!);
    }
    if (opts.workflowId) {
      const wfTarget = `workflow:${opts.workflowId}`;
      list = list.filter((m) => m.workflowId === opts.workflowId || m.to === wfTarget);
    }
    if (opts.fromPeer) {
      list = list.filter((m) => m.from === opts.fromPeer);
    }
    if (opts.targetPeer && opts.targetPeer !== "all") {
      list = list.filter((m) =>
        this.doesMessageMatchTarget(m, opts.targetPeer!, state.workflows),
      );
    }
    if (opts.unreadOnly) {
      const reader = opts.targetPeer && opts.targetPeer !== "all" ? opts.targetPeer : null;
      list = list.filter((m) => {
        if (m.deliveryStatus === "read") return false;
        if (reader && Array.isArray(m.readBy) && m.readBy.includes(reader)) return false;
        const wfId = m.workflowId ?? (m.to.startsWith("workflow:") ? m.to.slice("workflow:".length) : undefined);
        if (wfId && state.workflows[wfId]?.status === "archived") return false;
        return true;
      });
    }

    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    return {
      messages: list.slice(-limit),
      lastSeq: state.nextPeerSeq - 1,
    };
  }

  public claimUndeliveredPeerMessages(
    targetPeer: string,
    opts: { highPriorityOnly?: boolean; directOnly?: boolean; limit?: number } = {},
  ): PeerMessage[] {
    return this.mutateState((state) => {
      const now = new Date().toISOString();
      const maxCount = Math.max(1, Math.min(opts.limit ?? 15, 50));
      const claimed: PeerMessage[] = [];

      for (const msg of state.peerMessages) {
        if (msg.from === targetPeer) continue;
        if (msg.deliveryStatus === "read") continue;
        if (Array.isArray(msg.readBy) && msg.readBy.includes(targetPeer)) continue;
        if (Array.isArray(msg.deliveredTo) && msg.deliveredTo.includes(targetPeer)) continue;

        const isDirect = msg.to === targetPeer;
        const wfId =
          msg.workflowId ??
          (msg.to.startsWith("workflow:") ? msg.to.slice("workflow:".length) : undefined);
        if (wfId && state.workflows[wfId]?.status === "archived") continue;
        if (opts.directOnly && !isDirect) continue;
        if (!isDirect && !this.doesMessageMatchTarget(msg, targetPeer, state.workflows)) continue;

        // Direct messages already delivered live/hook shouldn't be re-claimed.
        if (isDirect && msg.deliveryStatus !== "queued") continue;

        if (opts.highPriorityOnly) {
          const isUrgent =
            msg.priority === "high" || msg.kind === "task" || msg.kind === "blocker";
          if (!isUrgent) continue;
        }

        if (!Array.isArray(msg.deliveredTo)) msg.deliveredTo = [];
        msg.deliveredTo.push(targetPeer);
        if (isDirect) {
          msg.deliveryStatus = "delivered_hook";
          msg.deliveredAt = now;
        }
        claimed.push({ ...msg });
        if (claimed.length >= maxCount) break;
      }

      return claimed;
    });
  }

  public markPeerMessagesRead(upToSeq: number, targetPeer?: string): number {
    return this.mutateState((state) => {
      const now = new Date().toISOString();
      let count = 0;
      for (const msg of state.peerMessages) {
        if (msg.seq > upToSeq) continue;
        if (targetPeer && targetPeer !== "all") {
          if (!this.doesMessageMatchTarget(msg, targetPeer, state.workflows)) continue;
          if (!Array.isArray(msg.readBy)) msg.readBy = [];
          if (!msg.readBy.includes(targetPeer)) {
            msg.readBy.push(targetPeer);
            count += 1;
          }
          if (msg.to === targetPeer && msg.deliveryStatus !== "read") {
            msg.deliveryStatus = "read";
            msg.readAt = now;
          }
        } else if (msg.deliveryStatus !== "read") {
          msg.deliveryStatus = "read";
          msg.readAt = now;
          count += 1;
        }
      }
      return count;
    });
  }

  public saveWorkflow(workflow: WorkflowRun): WorkflowRun {
    return this.mutateState((state) => {
      state.workflows[workflow.workflowId] = workflow;
      return workflow;
    });
  }

  public getWorkflow(workflowId: string): WorkflowRun | undefined {
    return this.readState().workflows[workflowId];
  }

  public listWorkflows(includeArchived = false): WorkflowRun[] {
    const all = Object.values(this.readState().workflows);
    const filtered = includeArchived ? all : all.filter((w) => w.status !== "archived");
    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public mutateWorkflow<T>(workflowId: string, fn: (wf: WorkflowRun) => T): T {
    return this.mutateState((state) => {
      const wf = state.workflows[workflowId];
      if (!wf) {
        throw new Error(`Workflow "${workflowId}" not found.`);
      }
      const res = fn(wf);
      wf.updatedAt = new Date().toISOString();
      return res;
    });
  }

  public cleanupArchivedWorkflow(workflowId: string): {
    updatedPeers: number;
    closedMessages: number;
  } {
    const wfTarget = `workflow:${workflowId}`;
    return this.mutateState((state) => {
      const now = new Date().toISOString();
      let updatedPeers = 0;
      for (const peer of Object.values(state.peers)) {
        if (Array.isArray(peer.workflowIds) && peer.workflowIds.includes(workflowId)) {
          const next = peer.workflowIds.filter((id) => id !== workflowId);
          peer.workflowIds = next.length > 0 ? next : undefined;
          updatedPeers += 1;
        }
      }

      let closedMessages = 0;
      for (const msg of state.peerMessages) {
        if (
          msg.deliveryStatus !== "read" &&
          (msg.workflowId === workflowId || msg.to === wfTarget)
        ) {
          msg.deliveryStatus = "read";
          msg.readAt = now;
          closedMessages += 1;
        }
      }

      return { updatedPeers, closedMessages };
    });
  }

  public cleanupAllArchivedWorkflows(): { updatedPeers: number; closedMessages: number } {
    const pre = this.readState();
    const archivedIds = new Set(
      Object.values(pre.workflows)
        .filter((w) => w.status === "archived")
        .map((w) => w.workflowId),
    );
    if (archivedIds.size === 0) return { updatedPeers: 0, closedMessages: 0 };

    const needsPeerCleanup = Object.values(pre.peers).some(
      (p) => Array.isArray(p.workflowIds) && p.workflowIds.some((id) => archivedIds.has(id)),
    );
    const needsMsgCleanup = pre.peerMessages.some((m) => {
      if (m.deliveryStatus === "read") return false;
      const wfId = m.workflowId ?? (m.to.startsWith("workflow:") ? m.to.slice("workflow:".length) : undefined);
      return Boolean(wfId && archivedIds.has(wfId));
    });
    if (!needsPeerCleanup && !needsMsgCleanup) {
      return { updatedPeers: 0, closedMessages: 0 };
    }

    let updatedPeers = 0;
    let closedMessages = 0;
    for (const id of archivedIds) {
      const res = this.cleanupArchivedWorkflow(id);
      updatedPeers += res.updatedPeers;
      closedMessages += res.closedMessages;
    }
    return { updatedPeers, closedMessages };
  }

  public writeRuntimeInfo(info: RuntimeEndpointInfo): void {
    this.withLock(() => {
      atomicWriteJson(this.runtimePath, info);
    });
  }

  public readRuntimeInfo(): RuntimeEndpointInfo | null {
    try {
      if (!fs.existsSync(this.runtimePath)) return null;
      const raw = fs.readFileSync(this.runtimePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RuntimeEndpointInfo>;
      if (!parsed.url || !parsed.token || typeof parsed.port !== "number") {
        return null;
      }
      return parsed as RuntimeEndpointInfo;
    } catch {
      return null;
    }
  }

  public clearRuntimeInfoIfOwned(pid: number): void {
    this.withLock(() => {
      const current = this.readRuntimeInfo();
      if (current && current.pid === pid) {
        try {
          fs.unlinkSync(this.runtimePath);
        } catch {
          // Ignore missing file.
        }
      }
    });
  }
}
