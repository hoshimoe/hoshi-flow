import { version as flowVersion } from "../../package.json";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { readCodexVersion, resolveCodexBinary } from "../shared/codexBinary.js";
import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  CodexModelSummary,
  ReasoningEffort,
  ReviewTargetInput,
  SandboxMode,
} from "../shared/types.js";
import {
  JsonRpcStdioTransport,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
  type ServerRequestHandler,
} from "./jsonRpcTransport.js";

// Compare file generations, never read, log or persist credentials. Atomic
// replacements can keep both the length and last-write time unchanged.
function authGeneration(home: string): string {
  const stat = statSync(join(home, "auth.json"), { bigint: true, throwIfNoEntry: false });
  if (!stat) return "absent";
  if (!stat.isFile()) throw new Error("Codex auth.json is not a regular file.");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export class CodexAuthChangedError extends Error {
  constructor() {
    super("Codex login changed. Retry after active work finishes and the login file is stable.");
  }
}

const DISPATCH_METHODS = new Set(["thread/start", "thread/resume", "turn/start", "turn/steer", "review/start"]);

export type ThreadSourceKind =
  | "cli"
  | "vscode"
  | "exec"
  | "appServer"
  | "subAgent"
  | "subAgentReview"
  | "subAgentCompact"
  | "subAgentThreadSpawn"
  | "subAgentOther"
  | "unknown";

export interface DynamicToolFunctionSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  deferLoading?: boolean;
}

export interface CodexThread {
  id: string;
  name: string | null;
  preview: string;
  cwd: string;
  model: string | null;
  modelProvider: string;
  createdAt: number;
  updatedAt: number;
  status: { type: string; activeFlags?: string[] };
  path?: string | null;
  source: unknown;
  ephemeral?: boolean;
  turns?: CodexTurn[];
}

export interface CodexTurn {
  id: string;
  status: string;
  items: Array<Record<string, unknown>>;
  error: { message?: string } | null;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
}

export interface CodexInitializeResult {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

export interface ThreadListOptions {
  limit?: number;
  cursor?: string | null;
  archived?: boolean;
  cwd?: string | string[];
  searchTerm?: string;
  sourceKinds?: ThreadSourceKind[];
  useStateDbOnly?: boolean;
  sortKey?: "created_at" | "updated_at";
}

export interface ThreadStartOptions {
  model?: string;
  cwd?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  developerInstructions?: string;
  ephemeral?: boolean;
  dynamicTools?: DynamicToolFunctionSpec[];
}

export interface ThreadResumeOptions {
  threadId: string;
  model?: string;
  cwd?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  developerInstructions?: string;
  excludeTurns?: boolean;
}

export interface TurnStartOptions {
  threadId: string;
  text: string;
  cwd?: string;
  model?: string;
  effort?: ReasoningEffort;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
}

export interface TurnSteerOptions {
  threadId: string;
  expectedTurnId: string;
  text: string;
}

export interface AppServerClientOptions {
  binaryPath?: string;
  clientName?: string;
  clientVersion?: string;
  transportFactory?: (binaryPath: string) => JsonRpcStdioTransport;
}

export const INTERACTIVE_SOURCE_KINDS: ThreadSourceKind[] = ["cli", "vscode", "appServer"];

export class CodexAppServerClient extends EventEmitter {
  private readonly options: AppServerClientOptions;
  private transport: JsonRpcStdioTransport | null = null;
  private initPromise: Promise<CodexInitializeResult> | null = null;
  private authHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  private generation: string | null = null;
  private closed = false;
  private dispatches = 0;
  private pendingRpc = 0;
  private serverRequestHandler: ServerRequestHandler | null = null;

  public codexBinary: string | null = null;
  public codexVersion: string | null = null;
  public initializeResult: CodexInitializeResult | null = null;
  public lastError: string | null = null;

  constructor(options: AppServerClientOptions = {}) {
    super();
    this.options = options;
  }

  public get isDispatching(): boolean {
    return this.dispatches > 0 || this.pendingRpc > 0 || this.initPromise !== null;
  }

  public get isConnected(): boolean {
    return Boolean(this.transport?.isRunning && this.initializeResult);
  }

  public get pid(): number | null {
    return this.transport?.pid ?? null;
  }

  public setServerRequestHandler(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
    if (this.transport) {
      this.transport.setServerRequestHandler(handler);
    }
  }

  public async ensureConnected(): Promise<CodexInitializeResult> {
    if (this.closed) throw new Error("Codex app-server client closed");
    if (this.initPromise) return this.initPromise;
    if (this.isConnected && this.initializeResult) return this.initializeResult;

    // A dispatch that lost its child must not continue on a new login.
    if (this.dispatches) throw new CodexAuthChangedError();
    this.initPromise = this.connectInternal();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  // Keep the same child for the whole start/resume + turn sequence. Parallel
  // dispatches may share a generation, but must never retire each other's child.
  public async withCurrentLogin<T>(busy: () => boolean, run: () => Promise<T>): Promise<T> {
    await this.ensureConnected();
    if (this.initPromise) await this.initPromise;
    if (this.generation !== authGeneration(this.authHome)) {
      if (this.dispatches || this.pendingRpc || busy()) throw new CodexAuthChangedError();
      const reconnect = this.replaceIdleChild();
      this.initPromise = reconnect;
      try {
        await reconnect;
      } finally {
        this.initPromise = null;
      }
    }
    this.checkLogin();
    this.dispatches++;
    try {
      return await run();
    } finally {
      this.dispatches--;
    }
  }

  private checkLogin(): void {
    if (!this.isConnected || this.generation !== authGeneration(this.authHome)) throw new CodexAuthChangedError();
  }

  private async replaceIdleChild(): Promise<CodexInitializeResult> {
    await this.retireChild();
    if (this.closed) throw new Error("Codex app-server client closed");
    return this.connectInternal();
  }

  private async connectInternal(): Promise<CodexInitializeResult> {
    const resolved = this.options.binaryPath
      ? { path: this.options.binaryPath, source: "explicit" }
      : resolveCodexBinary();
    this.codexBinary = resolved.path;
    this.codexVersion = this.options.transportFactory ? "mock" : readCodexVersion(resolved.path);

    const transport = this.options.transportFactory
      ? this.options.transportFactory(resolved.path)
      : new JsonRpcStdioTransport({
          command: resolved.path,
          args: ["-c", "thread_unload_delay_secs=1", "app-server", "--listen", "stdio://"],
          defaultTimeoutMs: 30_000,
        });

    if (this.serverRequestHandler) {
      transport.setServerRequestHandler(this.serverRequestHandler);
    }

    transport.on("notification", (notif: JsonRpcNotification) => {
      if (this.transport === transport) this.emit("notification", notif);
    });

    transport.on("error", (err: Error) => {
      if (this.transport !== transport) return;
      this.lastError = err.message;
      this.emit("error", err);
    });

    transport.on("exit", (info: { code: number | null; signal: string | null; closedByClient: boolean }) => {
      if (this.transport !== transport) return;
      this.transport = null;
      this.initializeResult = null;
      if (!info.closedByClient) {
        this.lastError = `codex app-server exited unexpectedly (code=${info.code ?? "null"})`;
      }
      this.emit("disconnect", info);
    });

    // Snapshot before spawn so a switch during initialize cannot be mistaken
    // for credentials already loaded by this child.
    const generation = authGeneration(this.authHome);
    transport.start();
    this.transport = transport;

    try {
      const initResult = await transport.request<CodexInitializeResult>(
        "initialize",
        {
          clientInfo: {
            name: this.options.clientName ?? "hoshi-flow",
            title: "Hoshi Flow",
            version: this.options.clientVersion ?? flowVersion,
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
        },
        15_000,
      );
      transport.notify("initialized");
      this.authHome = initResult.codexHome || this.authHome;
      this.generation = generation;
      this.initializeResult = initResult;
      this.lastError = null;
      return initResult;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      await transport.close();
      if (this.transport === transport) {
        this.transport = null;
      }
      throw err;
    }
  }

  private async rpc<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    await this.ensureConnected();
    if (!this.transport) {
      throw new Error("codex app-server transport unavailable");
    }
    // A login can also change while we await a thread ID or resolve a role.
    // Reject before writing the RPC. Never replay an already submitted turn.
    if (DISPATCH_METHODS.has(method)) this.checkLogin();
    this.pendingRpc++;
    try {
      return await this.transport.request<T>(method, params, timeoutMs);
    } finally {
      this.pendingRpc--;
    }
  }

  public async threadList(opts: ThreadListOptions = {}): Promise<{
    data: CodexThread[];
    nextCursor: string | null;
  }> {
    const params: Record<string, unknown> = {
      limit: opts.limit ?? 20,
      sortKey: opts.sortKey ?? "updated_at",
      useStateDbOnly: opts.useStateDbOnly ?? true,
      sourceKinds: opts.sourceKinds ?? INTERACTIVE_SOURCE_KINDS,
    };
    if (opts.cursor) params.cursor = opts.cursor;
    if (opts.archived !== undefined) params.archived = opts.archived;
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.searchTerm) params.searchTerm = opts.searchTerm;

    return this.rpc("thread/list", params, 20_000);
  }

  public async threadLoadedList(): Promise<{ data: string[]; nextCursor: string | null }> {
    return this.rpc("thread/loaded/list", {});
  }

  public async threadStart(opts: ThreadStartOptions): Promise<{
    thread: CodexThread;
    model: string;
    cwd: string;
  }> {
    const params: Record<string, unknown> = {};
    if (opts.model) params.model = opts.model;
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.sandbox) params.sandbox = opts.sandbox;
    if (opts.approvalPolicy) params.approvalPolicy = opts.approvalPolicy;
    if (opts.approvalsReviewer) params.approvalsReviewer = opts.approvalsReviewer;
    if (opts.developerInstructions) params.developerInstructions = opts.developerInstructions;
    if (opts.ephemeral !== undefined) params.ephemeral = opts.ephemeral;
    if (opts.dynamicTools && opts.dynamicTools.length > 0) {
      params.dynamicTools = opts.dynamicTools;
    }
    return this.rpc("thread/start", params, 30_000);
  }

  public async threadResume(opts: ThreadResumeOptions): Promise<{
    thread: CodexThread;
    model: string;
    cwd: string;
  }> {
    const params: Record<string, unknown> = {
      threadId: opts.threadId,
      excludeTurns: opts.excludeTurns ?? true,
    };
    if (opts.model) params.model = opts.model;
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.sandbox) params.sandbox = opts.sandbox;
    if (opts.approvalPolicy) params.approvalPolicy = opts.approvalPolicy;
    if (opts.approvalsReviewer) params.approvalsReviewer = opts.approvalsReviewer;
    if (opts.developerInstructions) params.developerInstructions = opts.developerInstructions;
    return this.rpc("thread/resume", params, 30_000);
  }

  public async threadRead(
    threadId: string,
    includeTurns = false,
  ): Promise<{ thread: CodexThread }> {
    return this.rpc("thread/read", { threadId, includeTurns }, 20_000);
  }

  public async threadTurnsList(
    threadId: string,
    opts: { limit?: number; sortDirection?: "asc" | "desc"; itemsView?: "summary" | "full" } = {},
  ): Promise<{ data: CodexTurn[]; nextCursor: string | null }> {
    return this.rpc(
      "thread/turns/list",
      {
        threadId,
        limit: opts.limit ?? 5,
        sortDirection: opts.sortDirection ?? "desc",
        itemsView: opts.itemsView ?? "summary",
      },
      20_000,
    );
  }

  public async threadItemsList(
    threadId: string,
    turnId?: string,
    opts: { limit?: number; sortDirection?: "asc" | "desc" } = {},
  ): Promise<{ data: Array<{ turnId?: string; item?: Record<string, unknown> } & Record<string, unknown>> }> {
    const params: Record<string, unknown> = {
      threadId,
      limit: opts.limit ?? 100,
      sortDirection: opts.sortDirection ?? "asc",
    };
    if (turnId) params.turnId = turnId;
    return this.rpc("thread/items/list", params, 20_000);
  }

  public async threadSetName(threadId: string, name: string): Promise<Record<string, unknown>> {
    return this.rpc("thread/name/set", { threadId, name });
  }

  public async threadUnsubscribe(threadId: string): Promise<{ status?: string }> {
    return this.rpc("thread/unsubscribe", { threadId }, 15_000);
  }

  public async threadArchive(threadId: string): Promise<Record<string, unknown>> {
    return this.rpc("thread/archive", { threadId }, 20_000);
  }

  public async threadUnarchive(threadId: string): Promise<{ thread?: CodexThread }> {
    return this.rpc("thread/unarchive", { threadId }, 20_000);
  }

  public async turnStart(opts: TurnStartOptions): Promise<{ turn: CodexTurn }> {
    const params: Record<string, unknown> = {
      threadId: opts.threadId,
      input: [{ type: "text", text: opts.text, text_elements: [] }],
    };
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.model) params.model = opts.model;
    if (opts.effort) params.effort = opts.effort;
    if (opts.approvalPolicy) params.approvalPolicy = opts.approvalPolicy;
    if (opts.approvalsReviewer) params.approvalsReviewer = opts.approvalsReviewer;
    return this.rpc("turn/start", params, 30_000);
  }

  public async turnSteer(opts: TurnSteerOptions): Promise<{ turnId: string }> {
    return this.rpc(
      "turn/steer",
      {
        threadId: opts.threadId,
        expectedTurnId: opts.expectedTurnId,
        input: [{ type: "text", text: opts.text, text_elements: [] }],
      },
      20_000,
    );
  }

  public async turnInterrupt(threadId: string, turnId: string): Promise<Record<string, unknown>> {
    return this.rpc("turn/interrupt", { threadId, turnId }, 15_000);
  }

  public async reviewStart(
    threadId: string,
    target: ReviewTargetInput = { type: "uncommittedChanges" },
    delivery: "inline" | "detached" = "inline",
  ): Promise<{ turn?: CodexTurn; reviewThreadId?: string }> {
    const normalizedTarget =
      target.type === "commit"
        ? { type: "commit", sha: target.sha, title: target.title ?? null }
        : target;
    return this.rpc(
      "review/start",
      {
        threadId,
        target: normalizedTarget,
        delivery,
      },
      30_000,
    );
  }

  public async modelList(limit = 30): Promise<CodexModelSummary[]> {
    const res = await this.rpc<{ data?: Array<Record<string, unknown>> }>("model/list", { limit });
    return (res.data ?? []).map((m) => {
      const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
        ? (m.supportedReasoningEfforts as Array<unknown>)
        : [];
      const supportedReasoningEfforts = rawEfforts
        .map((entry) => {
          if (typeof entry === "string") return entry;
          if (entry && typeof entry === "object") {
            const val = (entry as Record<string, unknown>).reasoningEffort;
            if (typeof val === "string") return val;
          }
          return "";
        })
        .filter(Boolean);

      return {
        id: String(m.id ?? m.model ?? ""),
        model: String(m.model ?? m.id ?? ""),
        displayName: String(m.displayName ?? m.model ?? m.id ?? ""),
        isDefault: Boolean(m.isDefault),
        supportedReasoningEfforts,
        defaultReasoningEffort:
          typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : null,
      };
    });
  }

  public async close(): Promise<void> {
    this.closed = true;
    await this.retireChild();
    await this.initPromise?.catch(() => undefined);
  }

  private async retireChild(): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    this.initializeResult = null;
    if (transport) {
      this.emit("disconnect", { code: null, signal: null, closedByClient: true });
      await transport.close();
    }
  }
}

export type { JsonRpcServerRequest, JsonRpcNotification };
