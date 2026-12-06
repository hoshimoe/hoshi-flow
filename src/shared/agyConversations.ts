import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgyConversationMeta, SessionContextPacket, SessionContextTurn } from "./types.js";

// Helper to interact with Antigravity's local ConversationService HTTP+JSON RPC
// and read local AGY conversation transcripts from ~/.gemini/antigravity/brain/<id>.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MSG_CHARS = 3500;

export interface TriggerAgyConversationInput {
  title: string;
  promptText: string;
  tags?: string[];
  model?: string;
  projectId?: string;
}

export interface TriggerAgyConversationResult {
  created: boolean;
  conversationId?: string;
  error?: string;
  launchPayload?: Record<string, unknown>;
}

export function buildAgyLaunchPayload(
  input: TriggerAgyConversationInput,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: input.title,
    model: input.model || "flash",
    tags: input.tags && input.tags.length > 0 ? input.tags : ["hoshi-flow"],
    prompt: [{ text: input.promptText }],
  };
  const projectId = input.projectId?.trim() || env.ANTIGRAVITY_PROJECT_ID?.trim();
  if (projectId) {
    body.projectId = projectId;
  }
  return body;
}

export async function getAgyConversationStatus(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  conversationId: string;
  title?: string;
  summary?: string;
  runState?: string;
  updateTime?: number;
}> {
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (lsAddress && csrfToken) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      timer.unref();
      try {
        const resp = await fetch(
          `http://${lsAddress}/product.v1.ConversationService/GetConversation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-antigravity-csrf-token": csrfToken,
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
): Promise<Map<string, { title?: string; summary?: string; runState?: string; updateTime?: number }>> {
  const result = new Map<string, { title?: string; summary?: string; runState?: string; updateTime?: number }>();
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) return result;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref();
    try {
      const resp = await fetch(
        `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrfToken,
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

  const lsMeta = await fetchLsConversationMetadata(env, Math.max(limit, 30));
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
  const lsMeta = await fetchLsConversationMetadata(env, 30);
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
): Promise<TriggerAgyConversationResult> {
  const body = buildAgyLaunchPayload(input, env);
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) {
    return {
      created: false,
      error: "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not available in this process.",
      launchPayload: body,
    };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    timer.unref();
    try {
      const response = await fetch(
        `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrfToken,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          created: false,
          error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
        };
      }
      const data = (await response.json()) as { conversation?: { id?: string } };
      return {
        created: true,
        conversationId: data.conversation?.id,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      created: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
