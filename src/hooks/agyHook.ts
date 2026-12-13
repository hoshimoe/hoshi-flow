import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAgyLsConnection } from "../shared/agyConversations.js";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";
import type { BridgeStateFile, PeerMessage } from "../shared/types.js";

export interface AgyHookInput {
  hookEventName?: string;
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  cwd?: string;
  terminationReason?: string;
  continuationActive?: boolean;
}

export type AgyHookOutput = Record<string, unknown>;

const HEARTBEAT_THROTTLE_MS = 30_000;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function hasPendingCandidate(
  state: BridgeStateFile,
  peerId: string,
  opts: { directOnly?: boolean; highPriorityOnly?: boolean } = {},
): boolean {
  for (const msg of state.peerMessages) {
    if (msg.from === peerId) continue;
    if (msg.deliveryStatus === "read") continue;
    if (Array.isArray(msg.readBy) && msg.readBy.includes(peerId)) continue;
    if (Array.isArray(msg.deliveredTo) && msg.deliveredTo.includes(peerId)) continue;

    const isDirect = msg.to === peerId;
    if (opts.directOnly && !isDirect) continue;
    if (isDirect && msg.deliveryStatus !== "queued") continue;

    if (!isDirect) {
      let matches = false;
      if (msg.to === "broadcast") {
        matches = true;
      } else if (msg.to.startsWith("workflow:")) {
        const wfId = msg.to.slice("workflow:".length);
        const wf = state.workflows[wfId];
        if (wf && (wf.owner === peerId || wf.participants.includes(peerId))) {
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
): { systemText: string; userMarkdown: string } {
  const shortId = peerId.replace(/^agy:/, "").slice(0, 8);
  const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq), 0);

  const sysLines: string[] = [];
  if (includeIdentityHeader) {
    sysLines.push(
      `[Hoshi Flow] Your canonical peer ID is "${peerId}" (short: ${shortId}).`,
    );
  }
  sysLines.push(
    `[Hoshi Flow Peer Mail] You received ${messages.length} new peer message(s) addressed to ${peerId}:`,
  );

  const mdLines: string[] = [
    `**Hoshi Flow** · 收到 ${messages.length} 則同儕訊息（\`${shortId}\`）：`,
  ];

  for (const m of messages) {
    const scope = m.workflowId
      ? `workflow=${m.workflowId}${m.taskId ? ` task=${m.taskId}` : ""}`
      : `to=${m.to}`;
    sysLines.push(
      `\n--- #${m.seq} [${m.kind.toUpperCase()}${m.priority === "high" ? "/HIGH" : ""}] from=${m.from} (${scope}) ---`,
    );
    sysLines.push(`Title: ${m.title}`);
    sysLines.push(truncate(m.message, 2000));
    if (m.files?.length) {
      sysLines.push(`Files: ${m.files.join(", ")}`);
    }
    if (m.replyToId) {
      sysLines.push(`Reply-To: ${m.replyToId}`);
    }

    const fromShort = m.from.length > 20 ? `${m.from.slice(0, 14)}…` : m.from;
    mdLines.push(
      `- **#${m.seq} [${m.kind}]** \`${fromShort}\` — ${truncate(m.title, 80)}`,
    );
  }

  sysLines.push(
    `\n[Hoshi Flow Action] Reply via send_peer_message(from_session="${peerId}", to="<sender>", title="...", message="...", kind="reply"), or mark read via get_peer_messages(session_ref="${peerId}", ack_up_to_seq=${maxSeq}).`,
  );

  return {
    systemText: sysLines.join("\n"),
    userMarkdown: mdLines.join("\n"),
  };
}

function ensurePeerRegistered(
  store: StateStore,
  state: BridgeStateFile,
  payload: AgyHookInput,
  force: boolean,
): void {
  const convId = payload.conversationId?.trim();
  if (!convId) return;
  const peerId = `agy:${convId}`;
  const existing = state.peers[peerId];
  const lastSeenMs = existing?.lastSeenAt ? Date.parse(existing.lastSeenAt) : 0;
  if (!force && existing && Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs < HEARTBEAT_THROTTLE_MS) {
    return;
  }

  const derivedTitle =
    existing?.title ||
    (payload.lastUserInput
      ? truncate(payload.lastUserInput.split(/\r?\n/)[0]?.trim() || "", 72) || undefined
      : undefined);

  store.upsertPeer({
    peerId,
    platform: "agy",
    sessionId: convId,
    shortId: convId.slice(0, 8),
    title: derivedTitle,
    cwd: payload.cwd || existing?.cwd,
    workspacePaths:
      Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0
        ? payload.workspacePaths
        : existing?.workspacePaths,
  });
}

export function processAgyHookEvent(
  payload: AgyHookInput,
  store: StateStore,
  env: NodeJS.ProcessEnv = process.env,
): AgyHookOutput {
  // Capture live Antigravity Language Server address/CSRF token whenever Antigravity exposes them to hooks.
  store.syncAgyLsRuntimeFromEnv(env, {
    source: "hook",
    cwd: payload.cwd,
    workspacePaths: payload.workspacePaths,
  });

  const convId = payload.conversationId?.trim();
  const eventName = payload.hookEventName?.trim() || "";
  if (!convId || !eventName) {
    return {};
  }

  const peerId = `agy:${convId}`;
  const shortId = convId.slice(0, 8);
  const state = store.readState();

  if (eventName === "SessionStart") {
    ensurePeerRegistered(store, state, payload, true);
    const claimed = hasPendingCandidate(state, peerId)
      ? store.claimUndeliveredPeerMessages(peerId, { limit: 15 })
      : [];

    if (claimed.length > 0) {
      const { systemText } = formatPeerInjection(peerId, claimed, true);
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: systemText,
            },
          },
        ],
      };
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[Hoshi Flow] Your canonical AGY conversation peer ID is "${peerId}" (short: ${shortId}). Use this as from_session/session_ref when sending/reading peer messages or coordinating workflows via hoshi-flow_flow.`,
          },
        },
      ],
    };
  }

  if (eventName === "PreInvocation") {
    ensurePeerRegistered(store, state, payload, false);
    if (!hasPendingCandidate(state, peerId)) {
      return {};
    }
    const claimed = store.claimUndeliveredPeerMessages(peerId, { limit: 15 });
    if (claimed.length === 0) {
      return {};
    }
    const { systemText } = formatPeerInjection(peerId, claimed, false);
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: systemText,
          },
        },
      ],
    };
  }

  if (eventName === "Stop") {
    // Guard strictly against infinite continuation loops or fighting cancellations/errors.
    if (payload.continuationActive === true || payload.terminationReason !== "NO_TOOL_CALL") {
      return {};
    }
    if (!hasPendingCandidate(state, peerId, { directOnly: true, highPriorityOnly: true })) {
      return {};
    }
    const claimed = store.claimUndeliveredPeerMessages(peerId, {
      directOnly: true,
      highPriorityOnly: true,
      limit: 10,
    });
    if (claimed.length === 0) {
      return {};
    }
    const { systemText } = formatPeerInjection(peerId, claimed, false);
    return {
      decision: "continue",
      reason: systemText,
    };
  }

  return {};
}

async function runSyncLsEnv(): Promise<void> {
  const store = new StateStore(resolveSharedDataDir(process.env));
  const saved = store.syncAgyLsRuntimeFromEnv(process.env, {
    source: "shell_sync",
    cwd: process.cwd(),
    throttleMs: 0,
  });
  if (!saved) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        error:
          "ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are not set in this shell. Run this command inside an Antigravity terminal / agent shell, or enable the hoshi-flow/peer-bus sidecar.",
        dataDir: store.dataDir,
      })}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const verified = await verifyAgyLsConnection(process.env, store);
  process.stdout.write(
    `${JSON.stringify({
      ok: verified.ok,
      lsAddress: saved.lsAddress,
      source: saved.source,
      defaultProjectId: saved.defaultProjectId ?? null,
      agentapiAvailable: verified.agentapiAvailable,
      dataDir: store.dataDir,
      updatedAt: saved.updatedAt,
      ...(verified.error ? { error: verified.error } : {}),
    })}\n`,
  );
  if (!verified.ok) {
    process.exitCode = 1;
  }
}

function runCli(): void {
  if (process.argv.includes("--sync-ls-env")) {
    void runSyncLsEnv();
    return;
  }
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) {
      process.stdout.write("{}\n");
      return;
    }
    const payload = JSON.parse(raw) as AgyHookInput;
    const store = new StateStore(resolveSharedDataDir(process.env));
    const output = processAgyHookEvent(payload, store, process.env);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Hooks must never crash or block Antigravity on malformed input or transient I/O errors.
    process.stdout.write("{}\n");
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runCli();
}
