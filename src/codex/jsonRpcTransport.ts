import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcServerRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export type ServerRequestHandler = (
  request: JsonRpcServerRequest,
) => Promise<unknown> | unknown;

export interface JsonRpcTransportOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
  spawnFn?: typeof spawn;
}

interface PendingOutgoing {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class JsonRpcError extends Error {
  public readonly code: number;
  public readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class JsonRpcStdioTransport extends EventEmitter {
  private readonly options: JsonRpcTransportOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingOutgoing>();
  private readonly stderrTail: string[] = [];
  private serverRequestHandler: ServerRequestHandler | null = null;
  private closed = false;

  constructor(options: JsonRpcTransportOptions) {
    super();
    this.options = options;
  }

  public get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  public get isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  public getStderrTail(): string[] {
    return [...this.stderrTail];
  }

  public setServerRequestHandler(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  public start(): void {
    if (this.isRunning) return;
    this.closed = false;
    const spawner = this.options.spawnFn ?? spawn;
    const child = spawner(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    this.proc = child;
    this.rl = readline.createInterface({ input: child.stdout });

    this.rl.on("line", (line) => {
      this.handleLine(line);
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      for (const raw of text.split(/\r?\n/)) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        this.stderrTail.push(trimmed);
        if (this.stderrTail.length > 60) {
          this.stderrTail.shift();
        }
      }
      this.emit("stderr", text);
    });

    child.on("error", (err) => {
      this.rejectAllPending(new Error(`codex app-server process error: ${err.message}`));
      this.emit("error", err);
    });

    child.on("exit", (code, signal) => {
      const stderrSummary = this.stderrTail.slice(-5).join(" | ");
      const reason = `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})${
        stderrSummary ? `: ${stderrSummary}` : ""
      }`;
      this.rejectAllPending(new Error(reason));
      this.cleanupStreams();
      this.proc = null;
      this.emit("exit", { code, signal, closedByClient: this.closed });
    });
  }

  private cleanupStreams(): void {
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // Ignore close error.
      }
      this.rl = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.proc || !this.isRunning) {
      throw new Error("codex app-server is not running");
    }
    const line = `${JSON.stringify(payload)}\n`;
    this.proc.stdin.write(line, "utf8");
  }

  public request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.isRunning) {
      return Promise.reject(new Error(`Cannot send "${method}": codex app-server is not running`));
    }
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs ?? 30_000;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server RPC "${method}" timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      timer.unref();

      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) {
        payload.params = params;
      }

      try {
        this.writeJson(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public notify(method: string, params?: unknown): void {
    const payload: Record<string, unknown> = { method };
    if (params !== undefined) {
      payload.params = params;
    }
    this.writeJson(payload);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.emit("raw", trimmed);
      return;
    }

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === "string";

    if (hasId && !hasMethod) {
      // Response to an outgoing client request.
      const id = parsed.id as JsonRpcId;
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as JsonRpcErrorObject;
        entry.reject(new JsonRpcError(errObj.code ?? -32000, errObj.message ?? "RPC error", errObj.data));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      // Server-initiated request (e.g., item/tool/call, requestApproval, requestUserInput).
      const req: JsonRpcServerRequest = {
        id: parsed.id as JsonRpcId,
        method: parsed.method as string,
        params: parsed.params,
      };
      this.handleServerRequest(req);
      return;
    }

    if (!hasId && hasMethod) {
      // Server notification.
      const notif: JsonRpcNotification = {
        method: parsed.method as string,
        params: parsed.params,
      };
      this.emit("notification", notif);
    }
  }

  private async handleServerRequest(req: JsonRpcServerRequest): Promise<void> {
    if (!this.serverRequestHandler) {
      this.sendServerResponseError(req.id, -32601, `Unhandled server request: ${req.method}`);
      return;
    }
    try {
      const result = await this.serverRequestHandler(req);
      if (this.isRunning) {
        this.writeJson({ id: req.id, result: result ?? {} });
      }
    } catch (err) {
      if (err instanceof JsonRpcError) {
        this.sendServerResponseError(req.id, err.code, err.message, err.data);
      } else {
        this.sendServerResponseError(
          req.id,
          -32000,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  private sendServerResponseError(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    if (!this.isRunning) return;
    const error: Record<string, unknown> = { code, message };
    if (data !== undefined) {
      error.data = data;
    }
    try {
      this.writeJson({ id, error });
    } catch {
      // Ignore write failures if process already exited.
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending(new Error("codex app-server transport closed"));
    this.cleanupStreams();

    const child = this.proc;
    this.proc = null;
    if (!child) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill failure.
        }
        finish();
      }, 1500);
      timer.unref();

      child.once("exit", () => {
        clearTimeout(timer);
        finish();
      });

      try {
        child.stdin.end();
      } catch {
        // Ignore stdin close error.
      }
      try {
        child.kill();
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  }
}
