import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StateStore } from "./stateStore.js";
import type { ClaudeSessionMeta, SessionContextPacket, SessionContextTurn } from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MSG_CHARS = 3500;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

export function resolveClaudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HOSHI_FLOW_CLAUDE_PROJECTS_DIR?.trim() || env.CLAUDE_PROJECTS_DIR?.trim();
  if (explicit) return explicit;
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) return path.join(configDir, "projects");
  return path.join(os.homedir(), ".claude", "projects");
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    // Never include hidden thinking or tool_result blobs in summaries.
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join("\n").trim();
}

interface QuickClaudeTranscriptInfo {
  firstUserText: string;
  lastAssistantText: string;
  cwd?: string;
  model?: string;
  messageCount: number;
  mtimeSec: number;
}

function inspectClaudeJsonlQuick(filePath: string): QuickClaudeTranscriptInfo {
  let mtimeSec = 0;
  try {
    mtimeSec = Math.floor(fs.statSync(filePath).mtimeMs / 1000);
  } catch {
    return { firstUserText: "", lastAssistantText: "", messageCount: 0, mtimeSec: 0 };
  }

  let firstUserText = "";
  let lastAssistantText = "";
  let cwd: string | undefined;
  let model: string | undefined;
  let messageCount = 0;

  try {
    const stat = fs.statSync(filePath);
    // Avoid reading huge 50MB+ transcripts in full just for listing metadata:
    // read first 256 KiB and last 128 KiB when large.
    let raw: string;
    if (stat.size <= 384 * 1024) {
      raw = fs.readFileSync(filePath, "utf8");
    } else {
      const fd = fs.openSync(filePath, "r");
      try {
        const headBuf = Buffer.alloc(256 * 1024);
        const headRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
        const tailLen = 128 * 1024;
        const tailBuf = Buffer.alloc(tailLen);
        const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
        raw = `${headBuf.subarray(0, headRead).toString("utf8")}\n${tailBuf.subarray(0, tailRead).toString("utf8")}`;
      } finally {
        fs.closeSync(fd);
      }
    }

    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"cwd"')) {
        continue;
      }
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          cwd?: string;
          isSidechain?: boolean;
          message?: { role?: string; content?: unknown; model?: string };
        };
        if (obj.isSidechain) continue;
        if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
          cwd = obj.cwd.trim();
        }
        if (obj.type === "user" && obj.message) {
          const text = extractMessageText(obj.message.content);
          if (text) {
            messageCount += 1;
            if (!firstUserText) firstUserText = text;
          }
        } else if (obj.type === "assistant" && obj.message) {
          if (typeof obj.message.model === "string" && obj.message.model.trim()) {
            model = obj.message.model.trim();
          }
          const text = extractMessageText(obj.message.content);
          if (text) {
            messageCount += 1;
            lastAssistantText = text;
          }
        }
      } catch {
        // Ignore truncated/malformed JSONL lines.
      }
    }
  } catch {
    // Ignore unreadable file.
  }

  return { firstUserText, lastAssistantText, cwd, model, messageCount, mtimeSec };
}

interface DiscoveredClaudeFile {
  sessionId: string;
  filePath: string;
  mtimeMs: number;
}

function scanClaudeTranscriptFiles(env: NodeJS.ProcessEnv = process.env): DiscoveredClaudeFile[] {
  const projectsDir = resolveClaudeProjectsDir(env);
  if (!fs.existsSync(projectsDir)) return [];

  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const byId = new Map<string, DiscoveredClaudeFile>();
  for (const proj of projectDirs) {
    if (!proj.isDirectory()) continue;
    const projPath = path.join(projectsDir, proj.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(projPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const base = file.name.slice(0, -".jsonl".length);
      if (!UUID_RE.test(base)) continue;
      const fullPath = path.join(projPath, file.name);
      try {
        const stat = fs.statSync(fullPath);
        const existing = byId.get(base);
        if (!existing || stat.mtimeMs > existing.mtimeMs) {
          byId.set(base, { sessionId: base, filePath: fullPath, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Ignore transient unreadable file.
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function findClaudeTranscriptFile(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): DiscoveredClaudeFile | null {
  const cleaned = sessionId.trim().replace(/^claude:/i, "").trim().toLowerCase();
  if (!cleaned) return null;
  const files = scanClaudeTranscriptFiles(env);
  return files.find((f) => f.sessionId.toLowerCase() === cleaned) ?? null;
}

export function resolveClaudeSessionId(
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const cleaned = ref.trim().replace(/^claude:/i, "").trim().toLowerCase();
  if (!cleaned || cleaned.length < 6) return null;

  const files = scanClaudeTranscriptFiles(env);
  const matches: string[] = [];
  for (const item of files) {
    const lower = item.sessionId.toLowerCase();
    if (lower === cleaned) return item.sessionId;
    if (lower.startsWith(cleaned)) {
      matches.push(item.sessionId);
    }
  }

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Claude session prefix "${ref}" is ambiguous (${matches.slice(0, 5).join(", ")}). Please provide more characters.`,
    );
  }
  return null;
}

export function resolveClaudeSessionCwd(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): string | undefined {
  const disk = findClaudeTranscriptFile(sessionId, env);
  if (disk) {
    const info = inspectClaudeJsonlQuick(disk.filePath);
    if (info.cwd && fs.existsSync(info.cwd)) {
      return info.cwd;
    }
  }
  const peer = store?.readState().peers[`claude:${sessionId}`];
  if (peer?.cwd && fs.existsSync(peer.cwd)) {
    return peer.cwd;
  }
  return undefined;
}

export function listClaudeSessions(opts: {
  limit?: number;
  searchTerm?: string;
  env?: NodeJS.ProcessEnv;
  store?: StateStore;
} = {}): ClaudeSessionMeta[] {
  const env = opts.env ?? process.env;
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const needle = opts.searchTerm?.trim().toLowerCase();
  const files = scanClaudeTranscriptFiles(env);
  const scanCap = needle ? Math.min(files.length, 80) : Math.min(files.length, limit * 2);
  const state = opts.store?.readState();
  const peers = state?.peers ?? {};

  const out: ClaudeSessionMeta[] = [];
  const seenIds = new Set<string>();

  for (const item of files.slice(0, scanCap)) {
    const quick = inspectClaudeJsonlQuick(item.filePath);
    const peer = peers[`claude:${item.sessionId}`];
    const firstLine = quick.firstUserText.split(/\r?\n/)[0]?.trim() || "";
    const title = peer?.title || truncate(firstLine || item.sessionId.slice(0, 8), 80);
    const preview = truncate(quick.lastAssistantText || quick.firstUserText || "", 180);
    const cwd = quick.cwd || peer?.cwd;

    if (needle) {
      const hay = `${item.sessionId} ${title} ${preview} ${cwd ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }

    seenIds.add(item.sessionId);
    out.push({
      sessionId: item.sessionId,
      shortId: item.sessionId.slice(0, 8),
      title,
      preview,
      cwd,
      model: quick.model,
      updatedAt: quick.mtimeSec,
      messageCount: quick.messageCount,
      source: "claude_code_jsonl",
    });

    if (out.length >= limit) break;
  }

  // Also include registered Claude peers (e.g. claude:desktop or newly started sessions not yet on disk).
  if (out.length < limit) {
    for (const peer of Object.values(peers)) {
      if (peer.platform !== "claude") continue;
      if (seenIds.has(peer.sessionId)) continue;
      const title = peer.title || peer.peerId;
      if (needle) {
        const hay = `${peer.peerId} ${peer.sessionId} ${title} ${peer.cwd ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      const ts = Date.parse(peer.lastSeenAt);
      out.push({
        sessionId: peer.sessionId,
        shortId: peer.shortId || peer.sessionId.slice(0, 8),
        title,
        preview: "",
        cwd: peer.cwd,
        updatedAt: Number.isFinite(ts) ? Math.floor(ts / 1000) : 0,
        messageCount: 0,
        source: "peer_registry",
      });
      if (out.length >= limit) break;
    }
  }

  return out;
}

export function readClaudeSessionTranscript(
  sessionId: string,
  turnLimit = 8,
  env: NodeJS.ProcessEnv = process.env,
  store?: StateStore,
): SessionContextPacket | null {
  const cleanedId = sessionId.trim().replace(/^claude:/i, "");
  const disk = findClaudeTranscriptFile(cleanedId, env);
  if (!disk) return null;

  const raw = fs.readFileSync(disk.filePath, "utf8");
  const turns: SessionContextTurn[] = [];
  let current: SessionContextTurn | null = null;
  let firstUserLine = "";
  let cwd: string | null = null;
  let model: string | null = null;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: {
      type?: string;
      uuid?: string;
      cwd?: string;
      isSidechain?: boolean;
      message?: { role?: string; content?: unknown; model?: string };
    };
    try {
      obj = JSON.parse(line) as typeof obj;
    } catch {
      continue;
    }
    if (obj.isSidechain) continue;
    if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }

    if (obj.type === "user" && obj.message) {
      const text = extractMessageText(obj.message.content);
      if (!text) continue;
      if (!firstUserLine) firstUserLine = text.split(/\r?\n/)[0]?.trim() || "";
      if (current) turns.push(current);
      current = {
        turnId: obj.uuid,
        user: truncate(text, MAX_MSG_CHARS),
        assistant: "",
      };
    } else if (obj.type === "assistant" && obj.message) {
      if (typeof obj.message.model === "string" && obj.message.model.trim()) {
        model = obj.message.model.trim();
      }
      const text = extractMessageText(obj.message.content);
      if (!text) continue;
      const reply = truncate(text, MAX_MSG_CHARS);
      if (!current) {
        current = { turnId: obj.uuid, user: "", assistant: reply };
      } else {
        current.assistant = current.assistant ? `${current.assistant}\n\n${reply}` : reply;
      }
    }
  }
  if (current) turns.push(current);

  const recentTurns = turns.slice(-Math.max(1, Math.min(turnLimit, 20)));
  const peer = store?.readState().peers[`claude:${disk.sessionId}`];
  const title = peer?.title || truncate(firstUserLine || disk.sessionId.slice(0, 8), 80);

  const summaryLines = [
    `來源平台：Claude (${disk.sessionId})`,
    `來源會話 ID：claude:${disk.sessionId}`,
    `標題：${title}`,
    cwd ? `工作目錄：${cwd}` : "",
    model ? `模型：${model}` : "",
    "",
    `最近 ${recentTurns.length} 回合摘錄：`,
  ].filter((l, idx) => l !== "" || idx >= 5);

  for (let i = 0; i < recentTurns.length; i += 1) {
    const t = recentTurns[i];
    summaryLines.push(`--- 回合 ${i + 1} ---`);
    if (t.user) summaryLines.push(`使用者：${truncate(t.user, 1000)}`);
    if (t.assistant) summaryLines.push(`Claude：${truncate(t.assistant, 1600)}`);
  }

  return {
    platform: "claude",
    sessionId: disk.sessionId,
    shortId: disk.sessionId.slice(0, 8),
    title,
    cwd: cwd ?? peer?.cwd ?? null,
    model,
    status: "idle",
    recentTurns,
    modifiedFiles: [],
    recentInboxMessages: [],
    handoffSummaryText: summaryLines.join("\n"),
  };
}
