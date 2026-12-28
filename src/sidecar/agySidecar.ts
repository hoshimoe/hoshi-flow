import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatAgyPeerWakeContent,
  triggerAgyConversation,
  wakeAgyConversation,
} from "../shared/agyConversations.js";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";

export interface AgySidecarOptions {
  store?: StateStore;
  env?: NodeJS.ProcessEnv;
  token?: string;
  refreshIntervalMs?: number;
  sweepIntervalMs?: number;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = 1024 * 1024;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("Request body exceeds 1 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function constantTimeBearerCheck(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export class HoshiFlowAgySidecar {
  public readonly store: StateStore;
  public readonly token: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly refreshIntervalMs: number;
  private readonly sweepIntervalMs: number;
  private readonly startedAtMs = Date.now();
  private readonly attemptedMessageIds = new Set<string>();
  private server: http.Server | null = null;
  public port: number | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(options: AgySidecarOptions = {}) {
    this.env = options.env ?? process.env;
    this.store = options.store ?? new StateStore(resolveSharedDataDir(this.env));
    this.token = options.token ?? crypto.randomBytes(24).toString("hex");
    this.refreshIntervalMs = options.refreshIntervalMs ?? 10_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 2_000;
  }

  public get url(): string | null {
    return this.port !== null ? `http://127.0.0.1:${this.port}` : null;
  }

  public get hasLsEnv(): boolean {
    return Boolean(
      this.env.ANTIGRAVITY_LS_ADDRESS?.trim() && this.env.ANTIGRAVITY_CSRF_TOKEN?.trim(),
    );
  }

  public async start(): Promise<{ url: string; port: number; token: string; hasLs: boolean }> {
    if (this.server && this.port !== null) {
      return { url: this.url!, port: this.port, token: this.token, hasLs: this.hasLsEnv };
    }

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        srv.close();
        reject(err);
      };
      srv.once("error", onErr);
      srv.listen(0, "127.0.0.1", () => {
        srv.off("error", onErr);
        const addr = srv.address();
        this.port = typeof addr === "object" && addr ? addr.port : null;
        this.server = srv;
        resolve();
      });
    });

    this.publishLsRuntime(true);

    if (this.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => {
        this.publishLsRuntime(false);
      }, this.refreshIntervalMs);
      this.refreshTimer.unref();
    }

    if (this.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepQueuedAgyMessages();
      }, this.sweepIntervalMs);
      this.sweepTimer.unref();
    }

    return {
      url: this.url!,
      port: this.port!,
      token: this.token,
      hasLs: this.hasLsEnv,
    };
  }

  public publishLsRuntime(force: boolean): boolean {
    if (!this.hasLsEnv || !this.url) return false;
    const res = this.store.syncAgyLsRuntimeFromEnv(this.env, {
      source: "sidecar",
      pid: process.pid,
      sidecarUrl: this.url,
      sidecarToken: this.token,
      throttleMs: force ? 0 : Math.max(5_000, this.refreshIntervalMs),
    });
    return res !== null;
  }

  public async sweepQueuedAgyMessages(): Promise<number> {
    if (this.sweeping || !this.hasLsEnv) return 0;
    this.sweeping = true;
    let wokenCount = 0;
    try {
      const state = this.store.readState();
      const candidates = state.peerMessages.filter((msg) => {
        if (msg.deliveryStatus !== "queued") return false;
        if (msg.noAutoWake) return false;
        const isAgyTarget = msg.to.startsWith("agy:") || msg.to === "new:agy";
        if (!isAgyTarget) return false;
        if (msg.from === msg.to) return false;
        if (this.attemptedMessageIds.has(msg.id)) return false;
        const createdMs = Date.parse(msg.createdAt);
        if (!Number.isFinite(createdMs) || createdMs < this.startedAtMs) return false;
        return true;
      });

      for (const candidate of candidates.slice(0, 5)) {
        this.rememberAttempted(candidate.id);
        const claimed = this.store.claimPeerMessageForLiveWake(candidate.id, candidate.to);
        if (!claimed) continue;

        const formatted = formatAgyPeerWakeContent(claimed);
        if (claimed.to === "new:agy") {
          const created = await triggerAgyConversation(
            {
              title: `[Hoshi Flow] ${claimed.title}`,
              promptText: formatted.content,
              tags: ["hoshi-flow", claimed.kind, ...(claimed.workflowId ? [claimed.workflowId] : [])],
              skipSidecar: true,
            },
            this.env,
            this.store,
          );
          if (created.created && created.conversationId) {
            const spawnedPeer = `agy:${created.conversationId}`;
            this.store.upsertPeer({
              peerId: spawnedPeer,
              platform: "agy",
              sessionId: created.conversationId,
              shortId: created.conversationId.slice(0, 8),
              title: claimed.title,
              workflowIds: claimed.workflowId ? [claimed.workflowId] : undefined,
            });
            this.store.updatePeerMessageDelivery(claimed.id, {
              deliveryStatus: "delivered_live",
              deliveredTo: Array.from(new Set(["new:agy", spawnedPeer])),
            });
            wokenCount += 1;
          } else {
            this.store.updatePeerMessageDelivery(claimed.id, {
              deliveryStatus: "queued",
              deliveredTo: null,
              deliveredAt: null,
            });
          }
          continue;
        }

        const convId = claimed.to.slice("agy:".length);
        const wakeRes = await wakeAgyConversation(
          {
            conversationId: convId,
            title: formatted.title,
            message: formatted.content,
            seq: claimed.seq,
          },
          { env: this.env, skipSidecar: true },
        );

        if (wakeRes.woken) {
          wokenCount += 1;
        } else {
          // Roll back to queued so lifecycle hooks can still deliver on next invocation.
          this.store.updatePeerMessageDelivery(claimed.id, {
            deliveryStatus: "queued",
            deliveredTo: null,
            deliveredAt: null,
          });
        }
      }
    } catch {
      // Never crash background sweep loop.
    } finally {
      this.sweeping = false;
    }
    return wokenCount;
  }

  private rememberAttempted(id: string): void {
    this.attemptedMessageIds.add(id);
    if (this.attemptedMessageIds.size > 500) {
      const first = this.attemptedMessageIds.values().next().value;
      if (first) this.attemptedMessageIds.delete(first);
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${this.port ?? 80}`);

    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        service: "hoshi-flow-sidecar",
        pid: process.pid,
        hasLs: this.hasLsEnv,
      });
      return;
    }

    if (!constantTimeBearerCheck(req.headers.authorization, this.token)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/wake") {
      try {
        const body = (await readJsonBody(req)) as {
          conversationId?: string;
          title?: string;
          message?: string;
          asUser?: boolean;
          model?: string;
          seq?: number;
        };
        const result = await wakeAgyConversation(
          {
            conversationId: String(body.conversationId ?? ""),
            title: typeof body.title === "string" ? body.title : undefined,
            message: String(body.message ?? ""),
            asUser: Boolean(body.asUser),
            model: typeof body.model === "string" ? body.model : undefined,
            seq: typeof body.seq === "number" ? body.seq : undefined,
          },
          { env: this.env, store: this.store, skipSidecar: true },
        );
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, {
          woken: false,
          reason: "rpc_error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/create") {
      try {
        const body = (await readJsonBody(req)) as {
          title?: string;
          promptText?: string;
          tags?: string[];
          model?: string;
          projectId?: string;
          cwd?: string;
        };
        const result = await triggerAgyConversation(
          {
            title: String(body.title ?? "[Hoshi Flow]"),
            promptText: String(body.promptText ?? ""),
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
            model: typeof body.model === "string" ? body.model : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            cwd: typeof body.cwd === "string" ? body.cwd : undefined,
            skipSidecar: true,
          },
          this.env,
          this.store,
        );
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, {
          created: false,
          reason: "rpc_error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  public async close(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.store.clearAgyLsRuntimeIfOwned(process.pid);
    const srv = this.server;
    this.server = null;
    this.port = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

async function runCli(): Promise<void> {
  const sidecar = new HoshiFlowAgySidecar();
  const info = await sidecar.start();
  process.stdout.write(
    `[hoshi-flow-sidecar] Started on ${info.url} (pid=${process.pid}, hasLs=${info.hasLs}, dataDir=${sidecar.store.dataDir})\n`,
  );

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await sidecar.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  void runCli().catch((err) => {
    process.stderr.write(
      `[hoshi-flow-sidecar] Fatal error: ${err instanceof Error ? err.stack : String(err)}\n`,
    );
    process.exit(1);
  });
}
