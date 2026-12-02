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
  PendingRequest,
  ReasoningEffort,
  RoleDefaultOverride,
  RuntimeEndpointInfo,
  SandboxMode,
  SessionRole,
  UiLocale,
} from "./types.js";
import { normalizeModelAlias } from "./roles.js";

const MAX_INBOX_MESSAGES = 500;
const MAX_PENDING_QUESTIONS = 200;
const LOCK_STALE_MS = 15_000;
const LOCK_RETRY_MS = 15;
const LOCK_TIMEOUT_MS = 3_000;

export function resolveSharedDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.HOSHI_FLOW_DATA_DIR?.trim() || env.CODEX_BRIDGE_DATA_DIR?.trim();
  if (configured) return configured;
  return path.join(os.homedir(), ".hoshi-flow");
}

function defaultState(): BridgeStateFile {
  return {
    version: 1,
    nextSeq: 1,
    roleBindings: {},
    sessionRoles: {},
    inbox: [],
    pendingQuestions: {},
    modelDefaultEfforts: {},
    roleDefaults: {},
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
        roleBindings: parsed.roleBindings ?? {},
        sessionRoles: parsed.sessionRoles ?? {},
        inbox: Array.isArray(parsed.inbox) ? parsed.inbox : [],
        pendingQuestions: parsed.pendingQuestions ?? {},
        modelDefaultEfforts: parsed.modelDefaultEfforts ?? {},
        roleDefaults: parsed.roleDefaults ?? {},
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

  public savePendingQuestion(req: PendingRequest): void {
    this.mutateState((state) => {
      state.pendingQuestions[req.requestId] = req;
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
