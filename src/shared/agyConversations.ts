import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { normalizeWorkspaceKey, type StateStore } from "./stateStore.js";
import type {
  AgyConversationMeta,
  AgyLsRuntimeInfo,
  AgyWakeResult,
  PeerMessage,
  PeerMessageKind,
  SessionContextPacket,
  SessionContextTurn,
} from "./types.js";

// Helper to interact with Antigravity's local ConversationService HTTP+JSON RPC,
// the bundled `agentapi` CLI (for waking existing conversations and spawning new ones),
// and local AGY conversation transcripts under ~/.gemini/antigravity/brain/<id>.

const execFileAsync = promisify(execFile);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MSG_CHARS = 3500;
const MAX_WAKE_CONTENT_CHARS = 12_000;

export interface ResolvedAgyLsConnection {
  lsAddress: string;
  csrfToken: string;
  agentapiExe?: string;
  appDataDir?: string;
  defaultProjectId?: string;
  workspaceProjectIds?: Record<string, string>;
  sidecarUrl?: string;
  sidecarToken?: string;
  source: "env" | AgyLsRuntimeInfo["source"];
}

export interface AgentApiInvocation {
  command: string;
  prefixArgs: string[];
}

export interface TriggerAgyConversationInput {
  title: string;
  promptText: string;
  tags?: string[];
  model?: string;
  projectId?: string;
  cwd?: string;
  skipSidecar?: boolean;
}

export interface TriggerAgyConversationResult {
  created: boolean;
  conversationId?: string;
  method?: "conversation_service" | "sidecar" | "agentapi";
  reason?: "missing_ls_runtime" | "stale_ls_runtime" | "rpc_error";
  error?: string;
  launchPayload?: Record<string, unknown>;
}

export interface WakeAgyConversationInput {
  conversationId: string;
  title?: string;
  message: string;
  asUser?: boolean;
  model?: string;
  seq?: number;
}

export interface WakeAgyConversationOptions {
  env?: NodeJS.ProcessEnv;
  store?: StateStore;
  timeoutMs?: number;
  skipSidecar?: boolean;
}

export function buildAgyLsMissingHint(): string {
  return (
    "Antigravity LS runtime (ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN) is not available. " +
    "Enable the bundled Hoshi Flow sidecar (hoshi-flow/peer-bus) in ~/.gemini/config/config.json, " +
    "or run `node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env` once from an Antigravity shell."
  );
}

export function buildAgyLsStaleHint(detail?: string): string {
  const suffix = detail ? ` (${truncate(detail, 140)})` : "";
  return (
    `Cached Antigravity LS runtime is unreachable or expired${suffix}. ` +
    "Ensure the hoshi-flow/peer-bus sidecar is enabled, or re-run `node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env` from an Antigravity shell."
  );
}

export function classifyLsError(errText: string): "stale_ls_runtime" | "rpc_error" {
  if (
    /ECONNREFUSED|connectex|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|HTTP 401|HTTP 403|Unauthenticated|missing CSRF|invalid CSRF|csrf/i.test(
      errText,
    )
  ) {
    return "stale_ls_runtime";
  }
  return "rpc_error";
}

export function resolveAgyLsConnection(
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): ResolvedAgyLsConnection | null {
  const cached = store?.readAgyLsRuntime() ?? null;
  const envLs = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envCsrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim();

  if (envLs && envCsrf) {
    const sameAsCached = Boolean(cached && cached.lsAddress === envLs);
    return {
      lsAddress: envLs,
      csrfToken: envCsrf,
      agentapiExe: env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || cached?.agentapiExe,
      appDataDir: env.ANTIGRAVITY_APP_DATA_DIR?.trim() || cached?.appDataDir,
      defaultProjectId: env.ANTIGRAVITY_PROJECT_ID?.trim() || cached?.defaultProjectId,
      workspaceProjectIds: cached?.workspaceProjectIds,
      sidecarUrl: sameAsCached ? cached?.sidecarUrl : undefined,
      sidecarToken: sameAsCached ? cached?.sidecarToken : undefined,
      source: "env",
    };
  }

  if (cached?.lsAddress && cached.csrfToken) {
    return {
      lsAddress: cached.lsAddress,
      csrfToken: cached.csrfToken,
      agentapiExe: env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || cached.agentapiExe,
      appDataDir: env.ANTIGRAVITY_APP_DATA_DIR?.trim() || cached.appDataDir,
      defaultProjectId: env.ANTIGRAVITY_PROJECT_ID?.trim() || cached.defaultProjectId,
      workspaceProjectIds: cached.workspaceProjectIds,
      sidecarUrl: cached.sidecarUrl,
      sidecarToken: cached.sidecarToken,
      source: cached.source,
    };
  }

  return null;
}

export function hasAgyLsConnection(
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): boolean {
  return resolveAgyLsConnection(env, store) !== null;
}

export function resolveProjectIdForCwd(
  cwd?: string,
  explicitProjectId?: string,
  env: NodeJS.ProcessEnv = process.env,
  conn?: ResolvedAgyLsConnection | null,
): string | undefined {
  if (explicitProjectId?.trim()) return explicitProjectId.trim();
  if (env.ANTIGRAVITY_PROJECT_ID?.trim()) return env.ANTIGRAVITY_PROJECT_ID.trim();

  const map = conn?.workspaceProjectIds;
  if (cwd?.trim() && map) {
    const normTarget = normalizeWorkspaceKey(cwd);
    if (normTarget) {
      if (map[normTarget]) return map[normTarget];
      let bestKey = "";
      let bestProj: string | undefined;
      for (const [wsKey, projId] of Object.entries(map)) {
        if (!wsKey || !projId) continue;
        if (normTarget.startsWith(`${wsKey}/`) && wsKey.length > bestKey.length) {
          bestKey = wsKey;
          bestProj = projId;
        }
      }
      if (bestProj) return bestProj;
    }
  }

  return conn?.defaultProjectId?.trim() || undefined;
}

function parseWindowsAgentApiBat(batPath: string): AgentApiInvocation | null {
  try {
    if (!fs.existsSync(batPath)) return null;
    const raw = fs.readFileSync(batPath, "utf8");
    const quoted = raw.match(/"([^"]+)"\s+agentapi\b/i);
    if (quoted?.[1] && fs.existsSync(quoted[1])) {
      return { command: quoted[1], prefixArgs: ["agentapi"] };
    }
  } catch {
    // Ignore unreadable batch wrapper.
  }
  return null;
}

export function resolveAgentApiInvocation(
  env: NodeJS.ProcessEnv = process.env,
  conn?: ResolvedAgyLsConnection | null,
): AgentApiInvocation | null {
  // Explicit override (useful for custom installs and deterministic unit tests).
  const overrideBin = env.HOSHI_FLOW_AGENTAPI_BIN?.trim();
  if (overrideBin && fs.existsSync(overrideBin)) {
    const isJs = /\.(mjs|cjs|js)$/i.test(overrideBin);
    if (isJs) {
      return { command: process.execPath, prefixArgs: [overrideBin] };
    }
    return { command: overrideBin, prefixArgs: [] };
  }

  const exeCandidates = [env.ANTIGRAVITY_AGENTAPI_EXE?.trim(), conn?.agentapiExe?.trim()].filter(
    (p): p is string => Boolean(p),
  );
  for (const exe of exeCandidates) {
    if (fs.existsSync(exe)) {
      return { command: exe, prefixArgs: ["agentapi"] };
    }
  }

  const appDataDir =
    env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
    conn?.appDataDir?.trim() ||
    path.join(os.homedir(), ".gemini", "antigravity");
  const binDir = path.join(appDataDir, "bin");

  if (process.platform === "win32") {
    const batParsed = parseWindowsAgentApiBat(path.join(binDir, "agentapi.bat"));
    if (batParsed) return batParsed;
    const exeInBin = path.join(binDir, "agentapi.exe");
    if (fs.existsSync(exeInBin)) {
      return { command: exeInBin, prefixArgs: [] };
    }
  } else {
    const posixBin = path.join(binDir, "agentapi");
    if (fs.existsSync(posixBin)) {
      return { command: posixBin, prefixArgs: [] };
    }
  }

  // Search PATH directly without invoking a shell.
  const pathEnv = env.PATH || env.Path || "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    if (process.platform === "win32") {
      const batParsed = parseWindowsAgentApiBat(path.join(dir, "agentapi.bat"));
      if (batParsed) return batParsed;
      const exePath = path.join(dir, "agentapi.exe");
      if (fs.existsSync(exePath)) {
        return { command: exePath, prefixArgs: [] };
      }
    } else {
      const candidate = path.join(dir, "agentapi");
      if (fs.existsSync(candidate)) {
        return { command: candidate, prefixArgs: [] };
      }
    }
  }

  return null;
}

export function buildAgyLaunchPayload(
  input: TriggerAgyConversationInput,
  env: NodeJS.ProcessEnv = process.env,
  conn?: ResolvedAgyLsConnection | null,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: input.title,
    model: input.model || "flash",
    tags: input.tags && input.tags.length > 0 ? input.tags : ["hoshi-flow"],
    prompt: [{ text: input.promptText }],
  };
  const projectId = resolveProjectIdForCwd(input.cwd, input.projectId, env, conn);
  if (projectId) {
    body.projectId = projectId;
  }
  return body;
}

export function formatAgyPeerWakeContent(msg: PeerMessage): { title: string; content: string } {
  const targetShort = msg.to.replace(/^agy:/, "").slice(0, 8);
  const scope = msg.workflowId
    ? `workflow=${msg.workflowId}${msg.taskId ? ` task=${msg.taskId}` : ""}`
    : `to=${msg.to}`;
  const headerTag = `${msg.kind.toUpperCase()}${msg.priority === "high" ? "/HIGH" : ""}`;

  const lines: string[] = [
    `[Hoshi Flow Peer Mail] Incoming peer message #${msg.seq} [${headerTag}] for ${msg.to} (${targetShort}):`,
    `From: ${msg.from}${msg.fromLabel ? ` (${msg.fromLabel})` : ""} (${scope})`,
    `Title: ${msg.title}`,
  ];
  if (msg.files?.length) {
    lines.push(`Files: ${msg.files.join(", ")}`);
  }
  if (msg.artifacts?.length) {
    lines.push(`Artifacts: ${msg.artifacts.join(", ")}`);
  }
  if (msg.replyToId) {
    lines.push(`Reply-To: ${msg.replyToId}`);
  }
  lines.push("", msg.message, "", "--- Hoshi Flow Callback ---");
  if (msg.workflowId && msg.taskId) {
    lines.push(
      `- Update task progress via update_workflow_task(workflow_id="${msg.workflowId}", task_id="${msg.taskId}", status="in_progress"|"in_review"|"done"|"blocked", result_summary="...", files=[...]).`,
    );
  }
  lines.push(
    `- Reply via send_peer_message(from_session="${msg.to}", to="${msg.from}", title="Re: ${truncate(msg.title, 60)}", message="...", kind="reply", reply_to_id="${msg.id}"${msg.workflowId ? `, workflow_id="${msg.workflowId}"` : ""}${msg.taskId ? `, task_id="${msg.taskId}"` : ""}).`,
  );
  lines.push(
    `- Mark read via get_peer_messages(session_ref="${msg.to}", ack_up_to_seq=${msg.seq}).`,
  );

  let content = lines.join("\n");
  if (content.length > MAX_WAKE_CONTENT_CHARS) {
    const notice = `\n\n...[truncated; read full message #${msg.seq} via get_peer_messages(session_ref="${msg.to}", since_seq=${Math.max(0, msg.seq - 1)})]`;
    content = `${content.slice(0, MAX_WAKE_CONTENT_CHARS - notice.length)}${notice}`;
  }

  return {
    title: truncate(`[Hoshi Flow] ${msg.title}`, 120),
    content,
  };
}

async function runAgentApiCommand(
  invocation: AgentApiInvocation,
  subcommandArgs: string[],
  conn: ResolvedAgyLsConnection,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ ok: true; data: Record<string, unknown>; stdout: string } | { ok: false; error: string }> {
  const args = [...invocation.prefixArgs, ...subcommandArgs];
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...env,
    ANTIGRAVITY_LS_ADDRESS: conn.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: conn.csrfToken,
  };
  if (conn.defaultProjectId && !childEnv.ANTIGRAVITY_PROJECT_ID) {
    childEnv.ANTIGRAVITY_PROJECT_ID = conn.defaultProjectId;
  }

  try {
    const { stdout, stderr } = await execFileAsync(invocation.command, args, {
      env: childEnv,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const trimmedOut = (stdout || "").trim();
    const trimmedErr = (stderr || "").trim();
    if (trimmedOut) {
      try {
        const parsed = JSON.parse(trimmedOut) as Record<string, unknown>;
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          return { ok: false, error: parsed.error.trim() };
        }
        return { ok: true, data: parsed, stdout: trimmedOut };
      } catch {
        return { ok: true, data: { raw: trimmedOut }, stdout: trimmedOut };
      }
    }
    if (trimmedErr) {
      return { ok: false, error: trimmedErr };
    }
    return { ok: true, data: {}, stdout: "" };
  } catch (err) {
    const execErr = err as Error & { stdout?: string; stderr?: string };
    const rawDetail = (execErr.stderr || execErr.stdout || execErr.message || String(err)).trim();
    try {
      const parsed = JSON.parse(rawDetail) as { error?: string };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return { ok: false, error: parsed.error.trim() };
      }
    } catch {
      // Non-JSON stderr/stdout error.
    }
    return { ok: false, error: rawDetail || "agentapi invocation failed" };
  }
}

export async function wakeAgyConversation(
  input: WakeAgyConversationInput,
  opts: WakeAgyConversationOptions = {},
): Promise<AgyWakeResult> {
  const env = opts.env ?? process.env;
  const store = opts.store;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const conversationId = input.conversationId.trim().replace(/^agy:/i, "");
  if (!conversationId) {
    return {
      woken: false,
      conversationId: "",
      reason: "rpc_error",
      error: "Target AGY conversation ID is empty.",
    };
  }

  const conn = resolveAgyLsConnection(env, store);
  if (!conn) {
    return {
      woken: false,
      conversationId,
      reason: "missing_ls_runtime",
      error: buildAgyLsMissingHint(),
    };
  }

  let content = input.message;
  if (content.length > MAX_WAKE_CONTENT_CHARS) {
    const seqHint =
      typeof input.seq === "number"
        ? ` since_seq=${Math.max(0, input.seq - 1)}`
        : "";
    const notice = `\n\n...[truncated; read full message via get_peer_messages(session_ref="agy:${conversationId}"${seqHint})]`;
    content = `${content.slice(0, MAX_WAKE_CONTENT_CHARS - notice.length)}${notice}`;
  }

  const cleanTitle = input.title ? truncate(input.title.replace(/\r?\n/g, " ").trim(), 120) : undefined;

  // 1. Prefer the live Hoshi Flow Antigravity sidecar when available (has full sidecar privileges).
  if (conn.sidecarUrl && conn.sidecarToken && !opts.skipSidecar) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 8000));
    timer.unref();
    try {
      const resp = await fetch(`${conn.sidecarUrl.replace(/\/+$/, "")}/wake`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${conn.sidecarToken}`,
        },
        body: JSON.stringify({
          conversationId,
          title: cleanTitle,
          message: content,
          asUser: input.asUser,
          model: input.model,
        }),
        signal: controller.signal,
      });
      if (resp.ok) {
        const data = (await resp.json()) as AgyWakeResult;
        if (data.woken) {
          return { ...data, conversationId, method: "sidecar" };
        }
        // If sidecar is alive and reported a definitive RPC/stale error, return it directly.
        if (data.reason && data.reason !== "agentapi_missing") {
          return { ...data, conversationId, method: "sidecar" };
        }
      }
    } catch {
      // Sidecar unreachable; fall through to direct agentapi invocation below.
    } finally {
      clearTimeout(timer);
    }
  }

  // 2. Direct invocation via Antigravity's bundled `agentapi send-message`.
  const invocation = resolveAgentApiInvocation(env, conn);
  if (!invocation) {
    return {
      woken: false,
      conversationId,
      reason: "agentapi_missing",
      error: "Antigravity agentapi CLI executable was not found.",
    };
  }

  const subArgs: string[] = ["send-message"];
  if (cleanTitle) {
    subArgs.push(`--title=${cleanTitle}`);
  }
  if (input.asUser) {
    subArgs.push("--as-user");
    if (input.model?.trim()) {
      subArgs.push(`--model=${input.model.trim()}`);
    }
  }
  subArgs.push("--", conversationId, content);

  const res = await runAgentApiCommand(invocation, subArgs, conn, env, timeoutMs);
  if (res.ok) {
    return {
      woken: true,
      conversationId,
      method: "agentapi",
    };
  }

  const reason = classifyLsError(res.error);
  return {
    woken: false,
    conversationId,
    method: "agentapi",
    reason,
    error: reason === "stale_ls_runtime" ? buildAgyLsStaleHint(res.error) : res.error,
  };
}

export async function verifyAgyLsConnection(
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): Promise<{
  ok: boolean;
  lsAddress?: string;
  source?: ResolvedAgyLsConnection["source"];
  projectId?: string;
  agentapiAvailable: boolean;
  error?: string;
}> {
  const conn = resolveAgyLsConnection(env, store);
  if (!conn) {
    return {
      ok: false,
      agentapiAvailable: Boolean(resolveAgentApiInvocation(env, null)),
      error: buildAgyLsMissingHint(),
    };
  }

  const agentapiAvailable = Boolean(resolveAgentApiInvocation(env, conn));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  timer.unref();
  try {
    const resp = await fetch(
      `http://${conn.lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify({ pageSize: 1, includeArchived: false }),
        signal: controller.signal,
      },
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      return {
        ok: false,
        lsAddress: conn.lsAddress,
        source: conn.source,
        projectId: conn.defaultProjectId,
        agentapiAvailable,
        error: `HTTP ${resp.status}: ${text.slice(0, 160)}`,
      };
    }
    return {
      ok: true,
      lsAddress: conn.lsAddress,
      source: conn.source,
      projectId: conn.defaultProjectId,
      agentapiAvailable,
    };
  } catch (err) {
    return {
      ok: false,
      lsAddress: conn.lsAddress,
      source: conn.source,
      projectId: conn.defaultProjectId,
      agentapiAvailable,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function getAgyConversationStatus(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): Promise<{
  conversationId: string;
  title?: string;
  summary?: string;
  runState?: string;
  updateTime?: number;
}> {
  const conn = resolveAgyLsConnection(env, store);
  if (conn) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      timer.unref();
      try {
        const resp = await fetch(
          `http://${conn.lsAddress}/product.v1.ConversationService/GetConversation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-antigravity-csrf-token": conn.csrfToken,
            },
            body: JSON.stringify({ conversationId }),
            signal: controller.signal,
          },
        );
        if (resp.ok) {
          const conv = (await resp.json()) as {
            id?: string;
            annotations?: { title?: string };
            state?: { summary?: string; runState?: string; updateTime?: string };
          };
          const ts = conv.state?.updateTime
            ? Math.floor(Date.parse(conv.state.updateTime) / 1000)
            : undefined;
          return {
            conversationId,
            title: conv.annotations?.title || undefined,
            summary: conv.state?.summary || undefined,
            runState: conv.state?.runState || undefined,
            updateTime: Number.isFinite(ts) ? ts : undefined,
          };
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall back to local transcript mtime below.
    }
  }
  const brainDir = resolveAgyBrainDir(env);
  const transcriptPath = path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
  const quick = inspectTranscriptQuick(transcriptPath);
  const firstLine = quick.firstUserText.split(/\r?\n/)[0]?.trim() || "";
  return {
    conversationId,
    title: firstLine ? truncate(firstLine, 80) : undefined,
    updateTime: quick.mtimeSec || undefined,
  };
}

export function resolveAgyBrainDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ANTIGRAVITY_BRAIN_DIR?.trim();
  if (configured) return configured;
  const appData = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appData) return path.join(appData, "brain");
  return path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

function stripUserRequestTags(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const inner = match ? match[1] : raw;
  return inner.trim();
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

async function fetchLsConversationMetadata(
  env: NodeJS.ProcessEnv,
  limit: number,
  store?: StateStore,
): Promise<Map<string, { title?: string; summary?: string; runState?: string; updateTime?: number }>> {
  const result = new Map<string, { title?: string; summary?: string; runState?: string; updateTime?: number }>();
  const conn = resolveAgyLsConnection(env, store);
  if (!conn) return result;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref();
    try {
      const resp = await fetch(
        `http://${conn.lsAddress}/product.v1.ConversationService/ListConversations`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": conn.csrfToken,
          },
          body: JSON.stringify({ pageSize: Math.min(limit, 50), includeArchived: false }),
          signal: controller.signal,
        },
      );
      if (!resp.ok) return result;
      const payload = (await resp.json()) as {
        conversations?: Array<{
          id?: string;
          annotations?: { title?: string };
          state?: { summary?: string; runState?: string; updateTime?: string };
        }>;
      };
      for (const conv of payload.conversations ?? []) {
        if (!conv.id) continue;
        const ts = conv.state?.updateTime ? Math.floor(Date.parse(conv.state.updateTime) / 1000) : undefined;
        result.set(conv.id, {
          title: conv.annotations?.title || undefined,
          summary: conv.state?.summary || undefined,
          runState: conv.state?.runState || undefined,
          updateTime: Number.isFinite(ts) ? ts : undefined,
        });
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Best-effort enrichment only.
  }
  return result;
}

function inspectTranscriptQuick(transcriptPath: string): {
  firstUserText: string;
  messageCount: number;
  mtimeSec: number;
} {
  let mtimeSec = 0;
  try {
    mtimeSec = Math.floor(fs.statSync(transcriptPath).mtimeMs / 1000);
  } catch {
    return { firstUserText: "", messageCount: 0, mtimeSec: 0 };
  }

  let firstUserText = "";
  let messageCount = 0;
  try {
    const raw = fs.readFileSync(transcriptPath, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      try {
        const obj = JSON.parse(line) as { type?: string; content?: string };
        if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
          const clean = stripUserRequestTags(obj.content);
          if (clean) {
            messageCount += 1;
            if (!firstUserText) firstUserText = clean;
          }
        } else if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
          messageCount += 1;
        }
      } catch {
        // Ignore malformed JSONL lines.
      }
    }
  } catch {
    // Ignore unreadable transcript.
  }
  return { firstUserText, messageCount, mtimeSec };
}

export async function listAgyConversations(opts: {
  limit?: number;
  searchTerm?: string;
  env?: NodeJS.ProcessEnv;
  store?: StateStore;
} = {}): Promise<AgyConversationMeta[]> {
  const env = opts.env ?? process.env;
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const brainDir = resolveAgyBrainDir(env);
  if (!fs.existsSync(brainDir)) return [];

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const lsMeta = await fetchLsConversationMetadata(env, Math.max(limit, 30), opts.store);
  const candidates: Array<{ id: string; transcriptPath: string; mtimeMs: number }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
    const transcriptPath = path.join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(transcriptPath)) continue;
    try {
      const stat = fs.statSync(transcriptPath);
      candidates.push({ id: entry.name, transcriptPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore unreadable file.
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const scanCap = opts.searchTerm ? Math.min(candidates.length, 80) : Math.min(candidates.length, limit * 2);
  const needle = opts.searchTerm?.trim().toLowerCase();

  const out: AgyConversationMeta[] = [];
  for (const item of candidates.slice(0, scanCap)) {
    const quick = inspectTranscriptQuick(item.transcriptPath);
    const meta = lsMeta.get(item.id);
    const firstLine = quick.firstUserText.split(/\r?\n/)[0]?.trim() || "";
    const title = meta?.title || truncate(firstLine || item.id.slice(0, 8), 80);
    const preview = truncate(meta?.summary || quick.firstUserText || "", 180);

    if (needle) {
      const hay = `${item.id} ${title} ${preview}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }

    out.push({
      conversationId: item.id,
      shortId: item.id.slice(0, 8),
      title,
      preview,
      updatedAt: meta?.updateTime ?? quick.mtimeSec,
      runState: meta?.runState,
      messageCount: quick.messageCount,
    });

    if (out.length >= limit) break;
  }

  return out;
}

export function resolveAgyConversationId(
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const cleaned = ref.trim().replace(/^agy:/i, "").trim().toLowerCase();
  if (!cleaned || cleaned.length < 6) return null;

  const brainDir = resolveAgyBrainDir(env);
  if (!fs.existsSync(brainDir)) return null;

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
    const lower = entry.name.toLowerCase();
    if (lower === cleaned) {
      return entry.name;
    }
    if (lower.startsWith(cleaned)) {
      const transcriptPath = path.join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(transcriptPath)) {
        matches.push(entry.name);
      }
    }
  }

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `AGY conversation prefix "${ref}" is ambiguous (${matches.slice(0, 5).join(", ")}). Please provide more characters.`,
    );
  }
  return null;
}

export async function readAgyConversationTranscript(
  conversationId: string,
  turnLimit = 8,
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): Promise<SessionContextPacket> {
  const brainDir = resolveAgyBrainDir(env);
  const transcriptPath = path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(transcriptPath)) {
    throw new Error(`AGY conversation transcript not found for "${conversationId}".`);
  }

  const raw = fs.readFileSync(transcriptPath, "utf8");
  const turns: SessionContextTurn[] = [];
  let current: SessionContextTurn | null = null;
  let firstUserLine = "";

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: { type?: string; content?: string; step_index?: number };
    try {
      obj = JSON.parse(line) as { type?: string; content?: string; step_index?: number };
    } catch {
      continue;
    }

    if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
      const userText = stripUserRequestTags(obj.content);
      if (!userText) continue;
      if (!firstUserLine) firstUserLine = userText.split(/\r?\n/)[0]?.trim() || "";
      if (current) turns.push(current);
      current = {
        turnId: typeof obj.step_index === "number" ? `step_${obj.step_index}` : undefined,
        user: truncate(userText, MAX_MSG_CHARS),
        assistant: "",
      };
    } else if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
      const reply = truncate(obj.content.trim(), MAX_MSG_CHARS);
      if (!current) {
        current = { user: "", assistant: reply };
      } else {
        current.assistant = current.assistant ? `${current.assistant}\n\n${reply}` : reply;
      }
    }
  }
  if (current) turns.push(current);

  const recentTurns = turns.slice(-Math.max(1, Math.min(turnLimit, 20)));
  const lsMeta = await fetchLsConversationMetadata(env, 30, store);
  const meta = lsMeta.get(conversationId);
  const title = meta?.title || truncate(firstUserLine || conversationId.slice(0, 8), 80);

  const summaryLines = [
    `來源平台：Antigravity (AGY / Gemini)`,
    `來源對話 ID：${conversationId}`,
    `標題：${title}`,
    "",
    `最近 ${recentTurns.length} 回合摘錄：`,
  ];
  for (let i = 0; i < recentTurns.length; i += 1) {
    const t = recentTurns[i];
    summaryLines.push(`--- 回合 ${i + 1} ---`);
    if (t.user) summaryLines.push(`使用者：${truncate(t.user, 1000)}`);
    if (t.assistant) summaryLines.push(`Gemini：${truncate(t.assistant, 1600)}`);
  }

  return {
    platform: "agy",
    sessionId: conversationId,
    shortId: conversationId.slice(0, 8),
    title,
    status: meta?.runState ?? "idle",
    recentTurns,
    modifiedFiles: [],
    recentInboxMessages: [],
    handoffSummaryText: summaryLines.join("\n"),
  };
}

export async function triggerAgyConversation(
  input: TriggerAgyConversationInput,
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): Promise<TriggerAgyConversationResult> {
  const conn = resolveAgyLsConnection(env, store);
  const body = buildAgyLaunchPayload(input, env, conn);
  if (!conn) {
    return {
      created: false,
      reason: "missing_ls_runtime",
      error: buildAgyLsMissingHint(),
      launchPayload: body,
    };
  }

  // 1. Primary path: Connect HTTP+JSON ConversationService/CreateConversation (preserves tags & projectId).
  let primaryError = "";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    timer.unref();
    try {
      const response = await fetch(
        `http://${conn.lsAddress}/product.v1.ConversationService/CreateConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": conn.csrfToken,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (response.ok) {
        const data = (await response.json()) as { conversation?: { id?: string } };
        if (data.conversation?.id) {
          return {
            created: true,
            conversationId: data.conversation.id,
            method: "conversation_service",
          };
        }
        primaryError = "ConversationService/CreateConversation returned empty conversation ID";
      } else {
        const text = await response.text().catch(() => "");
        primaryError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    primaryError = err instanceof Error ? err.message : String(err);
  }

  // 2. Fallback: live Hoshi Flow sidecar /create endpoint (if running).
  if (conn.sidecarUrl && conn.sidecarToken && !input.skipSidecar) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    timer.unref();
    try {
      const resp = await fetch(`${conn.sidecarUrl.replace(/\/+$/, "")}/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${conn.sidecarToken}`,
        },
        body: JSON.stringify({
          title: input.title,
          promptText: input.promptText,
          tags: input.tags,
          model: input.model,
          projectId: typeof body.projectId === "string" ? body.projectId : undefined,
        }),
        signal: controller.signal,
      });
      if (resp.ok) {
        const data = (await resp.json()) as TriggerAgyConversationResult;
        if (data.created && data.conversationId) {
          return { ...data, method: "sidecar" };
        }
      }
    } catch {
      // Ignore sidecar fallback failure and try direct agentapi if appropriate.
    } finally {
      clearTimeout(timer);
    }
  }

  // 3. Fallback: direct `agentapi new-conversation` (when ConversationService returned a non-auth RPC error).
  const primaryReason = classifyLsError(primaryError);
  if (primaryReason !== "stale_ls_runtime") {
    const invocation = resolveAgentApiInvocation(env, conn);
    if (invocation) {
      const subArgs: string[] = ["new-conversation"];
      if (input.model?.trim()) {
        subArgs.push(`--model=${input.model.trim()}`);
      }
      if (input.title?.trim()) {
        subArgs.push(`--title=${truncate(input.title.replace(/\r?\n/g, " ").trim(), 120)}`);
      }
      subArgs.push("--", input.promptText);
      const res = await runAgentApiCommand(invocation, subArgs, conn, env, 10_000);
      if (res.ok) {
        const respObj = res.data.response as
          | { newConversation?: { conversationId?: string } }
          | undefined;
        const convId =
          respObj?.newConversation?.conversationId ||
          (typeof res.data.conversationId === "string" ? res.data.conversationId : undefined);
        if (convId) {
          return {
            created: true,
            conversationId: convId,
            method: "agentapi",
          };
        }
      }
    }
  }

  return {
    created: false,
    reason: primaryReason,
    error: primaryReason === "stale_ls_runtime" ? buildAgyLsStaleHint(primaryError) : primaryError,
    launchPayload: body,
  };
}

export interface OfflineAgyPeerDeliveryInput {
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
  fallbackMode: "offline_queued" | "standalone_store";
}

export interface OfflineAgyPeerDeliveryResult {
  ok: true;
  mode: "direct_agy_ls" | "offline_queued" | "standalone_store";
  message: PeerMessage;
  delivery: "delivered_live" | "queued_for_agy";
  targetPeer: string;
  agyConversation?: TriggerAgyConversationResult;
  agyWake?: AgyWakeResult;
  deliveryHint: string;
}

function resolveOfflineAgyTarget(
  rawTo: string,
  store: StateStore,
  env: NodeJS.ProcessEnv,
): { kind: "new_agy" } | { kind: "existing_agy"; canonical: string; sessionId: string; label: string } | null {
  const trimmed = rawTo.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "new:agy") {
    return { kind: "new_agy" };
  }
  if (/^agy:/i.test(trimmed)) {
    const suffix = trimmed.slice(4).trim();
    if (!suffix) return null;
    const diskId = resolveAgyConversationId(trimmed, env);
    if (diskId) {
      const peer = store.readState().peers[`agy:${diskId}`];
      return {
        kind: "existing_agy",
        canonical: `agy:${diskId}`,
        sessionId: diskId,
        label: peer?.title ? `AGY: ${peer.title}` : `agy:${diskId.slice(0, 8)}`,
      };
    }
    const lowerSuffix = suffix.toLowerCase();
    const regMatches = store
      .listPeers()
      .filter(
        (p) =>
          p.platform === "agy" &&
          (p.sessionId.toLowerCase() === lowerSuffix || p.sessionId.toLowerCase().startsWith(lowerSuffix)),
      );
    if (regMatches.length === 1) {
      const reg = regMatches[0];
      return {
        kind: "existing_agy",
        canonical: reg.peerId,
        sessionId: reg.sessionId,
        label: reg.title ? `AGY: ${reg.title}` : `agy:${reg.sessionId.slice(0, 8)}`,
      };
    }
    return {
      kind: "existing_agy",
      canonical: `agy:${suffix}`,
      sessionId: suffix,
      label: `agy:${suffix.slice(0, 8)}`,
    };
  }
  return null;
}

export async function tryDeliverOfflineAgyPeerMessage(
  store: StateStore,
  input: OfflineAgyPeerDeliveryInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OfflineAgyPeerDeliveryResult | null> {
  const target = resolveOfflineAgyTarget(input.to, store, env);
  if (!target) return null;

  if (target.kind === "new_agy") {
    const promptLines = [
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
      `- Send messages or replies back to sender via send_peer_message(to="${input.from}", title="...", message="...", kind="reply"|"progress").`,
    ].filter((line, idx) => line !== "" || idx >= 5);

    const agyConversation = await triggerAgyConversation(
      {
        title: `[Hoshi Flow] ${input.title}`,
        promptText: promptLines.join("\n"),
        tags: ["hoshi-flow", input.kind, ...(input.workflowId ? [input.workflowId] : [])],
        model: input.model,
        cwd: input.cwd,
      },
      env,
      store,
    );

    const canonicalTo =
      agyConversation.created && agyConversation.conversationId
        ? `agy:${agyConversation.conversationId}`
        : "new:agy";

    if (agyConversation.created && agyConversation.conversationId) {
      store.upsertPeer({
        peerId: canonicalTo,
        platform: "agy",
        sessionId: agyConversation.conversationId,
        shortId: agyConversation.conversationId.slice(0, 8),
        title: input.title,
        cwd: input.cwd,
        workflowIds: input.workflowId ? [input.workflowId] : undefined,
      });
    }

    const msg = store.appendPeerMessage({
      from: input.from,
      fromLabel: input.fromLabel,
      to: canonicalTo,
      toLabel: agyConversation.created ? `AGY: ${input.title}` : "New AGY (pending spawn)",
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
      deliveryStatus: agyConversation.created ? "delivered_live" : "queued",
      deliveredTo: agyConversation.created ? [canonicalTo] : undefined,
    });

    return {
      ok: true,
      mode: agyConversation.created ? "direct_agy_ls" : input.fallbackMode,
      message: msg,
      delivery: agyConversation.created ? "delivered_live" : "queued_for_agy",
      targetPeer: canonicalTo,
      agyConversation,
      deliveryHint: agyConversation.created
        ? `Spawned new AGY conversation ${canonicalTo} directly via ${agyConversation.method ?? "conversation_service"}.`
        : `${agyConversation.error || buildAgyLsMissingHint()}`,
    };
  }

  // Existing AGY target
  store.upsertPeer({
    peerId: target.canonical,
    platform: "agy",
    sessionId: target.sessionId,
    shortId: target.sessionId.slice(0, 8),
    workflowIds: input.workflowId ? [input.workflowId] : undefined,
  });

  const isSelf = input.from === target.canonical;
  const shouldTryWake = input.deliverLive !== false && (!isSelf || input.deliverLive === true);

  if (!shouldTryWake) {
    const msg = store.appendPeerMessage({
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
      delivery: "queued_for_agy",
      targetPeer: target.canonical,
      deliveryHint:
        input.deliverLive === false
          ? "Queued for target AGY conversation (deliver_live=false)."
          : "Queued for target AGY conversation.",
    };
  }

  if (!hasAgyLsConnection(env, store)) {
    const msg = store.appendPeerMessage({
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
    const agyWake: AgyWakeResult = {
      woken: false,
      conversationId: target.sessionId,
      reason: "missing_ls_runtime",
      error: buildAgyLsMissingHint(),
    };
    return {
      ok: true,
      mode: input.fallbackMode,
      message: msg,
      delivery: "queued_for_agy",
      targetPeer: target.canonical,
      agyWake,
      deliveryHint: `Queued for target AGY conversation (${agyWake.error}). Will be auto-delivered via hooks on next invocation.`,
    };
  }

  // Optimistically mark delivered_live to prevent PreInvocation double-injection on wake.
  const optimistic = store.appendPeerMessage({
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
    deliveryStatus: "delivered_live",
    deliveredTo: [target.canonical],
  });

  const formatted = formatAgyPeerWakeContent(optimistic);
  const agyWake = await wakeAgyConversation(
    {
      conversationId: target.sessionId,
      title: formatted.title,
      message: formatted.content,
      seq: optimistic.seq,
    },
    { env, store },
  );

  if (agyWake.woken) {
    return {
      ok: true,
      mode: "direct_agy_ls",
      message: optimistic,
      delivery: "delivered_live",
      targetPeer: target.canonical,
      agyWake,
      deliveryHint: `Delivered live and woke AGY conversation ${target.canonical} via ${agyWake.method ?? "agentapi"}.`,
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
    delivery: "queued_for_agy",
    targetPeer: target.canonical,
    agyWake,
    deliveryHint: `Queued for target AGY conversation (live wake failed: ${agyWake.error ?? agyWake.reason ?? "unknown"}). Will be auto-delivered via hooks on next invocation.`,
  };
}
