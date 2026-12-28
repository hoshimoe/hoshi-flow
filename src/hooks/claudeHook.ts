import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";
import type { BridgeStateFile, PeerMessage } from "../shared/types.js";

export interface ClaudeHookInput {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  permission_mode?: string;
  prompt?: string;
  stop_hook_active?: boolean;
}

export type ClaudeHookOutput = Record<string, unknown>;

const HEARTBEAT_THROTTLE_MS = 30_000;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function getBoundAliasesForSession(state: BridgeStateFile, sessionId: string): string[] {
  const aliases: string[] = [];
  for (const [alias, binding] of Object.entries(state.claudeAliasBindings ?? {})) {
    if (binding?.sessionId === sessionId) {
      aliases.push(alias);
    }
  }
  return aliases;
}

function hasPendingCandidate(
  state: BridgeStateFile,
  peerIds: string[],
  opts: { directOnly?: boolean; highPriorityOnly?: boolean } = {},
): boolean {
  const peerSet = new Set(peerIds);
  for (const msg of state.peerMessages) {
    if (peerSet.has(msg.from)) continue;
    if (msg.deliveryStatus === "read") continue;
    if (Array.isArray(msg.readBy) && peerIds.some((id) => msg.readBy!.includes(id))) continue;
    if (Array.isArray(msg.deliveredTo) && peerIds.some((id) => msg.deliveredTo!.includes(id))) {
      continue;
    }

    const wfId =
      msg.workflowId ??
      (msg.to.startsWith("workflow:") ? msg.to.slice("workflow:".length) : undefined);
    if (wfId && state.workflows[wfId]?.status === "archived") continue;

    const isDirect = peerSet.has(msg.to);
    if (opts.directOnly && !isDirect) continue;
    if (isDirect && msg.deliveryStatus !== "queued") continue;

    if (!isDirect) {
      let matches = false;
      if (msg.to === "broadcast") {
        matches = true;
      } else if (msg.to.startsWith("workflow:")) {
        const wf = state.workflows[msg.to.slice("workflow:".length)];
        if (
          wf &&
          peerIds.some((id) => wf.owner === id || wf.participants.includes(id))
        ) {
          matches = true;
        }
      }
      if (!matches) continue;
    }

    if (opts.highPriorityOnly) {
      const isUrgent =
        msg.priority === "high" || msg.kind === "task" || msg.kind === "blocker";
      if (!isUrgent) continue;
    }

    return true;
  }
  return false;
}

function formatPeerInjection(
  peerId: string,
  messages: PeerMessage[],
  includeIdentityHeader: boolean,
): string {
  const shortId = peerId.replace(/^claude:/, "").slice(0, 8);
  const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq), 0);

  const lines: string[] = [];
  if (includeIdentityHeader) {
    lines.push(
      `[Hoshi Flow] Your canonical Claude peer ID is "${peerId}" (short: ${shortId}).`,
    );
  }
  lines.push(
    `[Hoshi Flow Peer Mail] You received ${messages.length} new peer message(s) addressed to ${peerId}:`,
  );

  for (const m of messages) {
    const scope = m.workflowId
      ? `workflow=${m.workflowId}${m.taskId ? ` task=${m.taskId}` : ""}`
      : `to=${m.to}`;
    lines.push(
      `\n--- #${m.seq} [${m.kind.toUpperCase()}${m.priority === "high" ? "/HIGH" : ""}] from=${m.from} (${scope}) ---`,
    );
    lines.push(`Title: ${m.title}`);
    lines.push(truncate(m.message, 2000));
    if (m.files?.length) {
      lines.push(`Files: ${m.files.join(", ")}`);
    }
    if (m.replyToId) {
      lines.push(`Reply-To: ${m.replyToId}`);
    }
  }

  lines.push(
    `\n[Hoshi Flow Action] Reply via mcp__hoshi_flow__send_peer_message(from_session="${peerId}", to="<sender>", title="...", message="...", kind="reply"), or mark read via mcp__hoshi_flow__get_peer_messages(session_ref="${peerId}", ack_up_to_seq=${maxSeq}).`,
  );

  return lines.join("\n");
}

function ensurePeerRegistered(
  store: StateStore,
  state: BridgeStateFile,
  payload: ClaudeHookInput,
  force: boolean,
): void {
  const sessionId = payload.session_id?.trim();
  if (!sessionId) return;
  const peerId = `claude:${sessionId}`;
  const existing = state.peers[peerId];
  const lastSeenMs = existing?.lastSeenAt ? Date.parse(existing.lastSeenAt) : 0;
  if (
    !force &&
    existing &&
    Number.isFinite(lastSeenMs) &&
    Date.now() - lastSeenMs < HEARTBEAT_THROTTLE_MS
  ) {
    return;
  }

  const derivedTitle =
    existing?.title ||
    (payload.prompt
      ? truncate(payload.prompt.split(/\r?\n/)[0]?.trim() || "", 72) || undefined
      : undefined);

  store.upsertPeer({
    peerId,
    platform: "claude",
    sessionId,
    shortId: sessionId.slice(0, 8),
    title: derivedTitle,
    cwd: payload.cwd || existing?.cwd,
  });
}

function claimForPeers(
  store: StateStore,
  peerIds: string[],
  opts: { directOnly?: boolean; highPriorityOnly?: boolean; limit?: number },
): PeerMessage[] {
  const seen = new Set<string>();
  const combined: PeerMessage[] = [];
  for (const id of peerIds) {
    const claimed = store.claimUndeliveredPeerMessages(id, opts);
    for (const msg of claimed) {
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
      combined.push(msg);
    }
  }
  combined.sort((a, b) => a.seq - b.seq);
  return combined.slice(0, opts.limit ?? 15);
}

export function processClaudeHookEvent(
  payload: ClaudeHookInput,
  store: StateStore,
  env: NodeJS.ProcessEnv = process.env,
): ClaudeHookOutput {
  const sessionId = payload.session_id?.trim();
  const eventName = payload.hook_event_name?.trim() || "";
  if (!sessionId || !eventName) {
    return {};
  }

  const peerId = `claude:${sessionId}`;
  const shortId = sessionId.slice(0, 8);
  const state = store.readState();

  // Headless wake child spawned by ClaudeSessionManager already carries the full wake prompt and manages its own queue.
  if (env.HOSHI_FLOW_CLAUDE_WAKE_CHILD === "1") {
    ensurePeerRegistered(store, state, payload, eventName === "SessionStart");
    return {};
  }

  const peerIds = [peerId, ...getBoundAliasesForSession(state, sessionId)];

  if (eventName === "SessionStart") {
    ensurePeerRegistered(store, state, payload, true);
    const claimed = hasPendingCandidate(state, peerIds)
      ? claimForPeers(store, peerIds, { limit: 15 })
      : [];

    const additionalContext =
      claimed.length > 0
        ? formatPeerInjection(peerId, claimed, true)
        : `[Hoshi Flow] Your canonical Claude session peer ID is "${peerId}" (short: ${shortId}). Use this as from_session/session_ref when sending or reading peer messages via hoshi_flow.`;

    return {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext,
      },
    };
  }

  if (eventName === "UserPromptSubmit") {
    ensurePeerRegistered(store, state, payload, false);
    if (!hasPendingCandidate(state, peerIds)) {
      return {};
    }
    const claimed = claimForPeers(store, peerIds, { limit: 15 });
    if (claimed.length === 0) {
      return {};
    }
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: formatPeerInjection(peerId, claimed, false),
      },
    };
  }

  if (eventName === "Stop") {
    // Strictly guard against infinite Stop continuation loops.
    if (payload.stop_hook_active === true) {
      return {};
    }
    if (!hasPendingCandidate(state, peerIds, { directOnly: true, highPriorityOnly: true })) {
      return {};
    }
    const claimed = claimForPeers(store, peerIds, {
      directOnly: true,
      highPriorityOnly: true,
      limit: 10,
    });
    if (claimed.length === 0) {
      return {};
    }
    return {
      decision: "block",
      reason: formatPeerInjection(peerId, claimed, false),
    };
  }

  return {};
}

function runCli(): void {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) {
      process.stdout.write("{}\n");
      return;
    }
    const payload = JSON.parse(raw) as ClaudeHookInput;
    const store = new StateStore(resolveSharedDataDir(process.env));
    const output = processClaudeHookEvent(payload, store, process.env);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Hooks must never crash or block Claude Code on malformed input or transient I/O errors.
    process.stdout.write("{}\n");
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runCli();
}
