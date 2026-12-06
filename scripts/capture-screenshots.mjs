import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const appHtmlPath = path.join(rootDir, "dist", "ui", "app.html");
const logoSvgPath = path.join(rootDir, "assets", "logo.svg");
const screenshotsDir = path.join(rootDir, "docs", "screenshots");

function findBrowser() {
  const candidates =
    process.platform === "win32"
      ? [
          process.env.CHROME_PATH,
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        ]
      : process.platform === "darwin"
        ? [
            process.env.CHROME_PATH,
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : [
            process.env.CHROME_PATH,
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
          ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error("No Chromium/Edge executable found. Set CHROME_PATH to capture screenshots.");
}

function createShowcaseData() {
  const nowSec = Math.floor(Date.now() / 1000);
  const devId = "10a00001-0000-4000-8000-000000000001";
  const reviewId = "10a00002-0000-4000-8000-000000000002";
  const testId = "10a00003-0000-4000-8000-000000000003";
  const agyArch = "20b00001-0000-4000-8000-000000000001";
  const agyUi = "20b00002-0000-4000-8000-000000000002";
  const agyDocs = "20b00003-0000-4000-8000-000000000003";

  const dashboard = {
    generatedAt: new Date().toISOString(),
    bridgeStatus: {
      connected: true,
      codexBinary: "codex",
      codexVersion: "codex-cli 0.173.0",
      appServerPid: 18420,
      reverseHttpUrl: "http://127.0.0.1:47835/mcp",
      dataDir: "~/.hoshi-flow",
      lastError: null,
    },
    roleBindings: {
      dev: devId,
      review: reviewId,
      test: testId,
    },
    sessions: [
      {
        sessionId: devId,
        shortId: "10a00001",
        role: "dev",
        roleLabel: "Dev Session",
        isRoleBound: true,
        handoffFrom: `agy:${agyArch}`,
        name: "Implement OAuth2 PKCE + Token Rotation",
        preview: "Add PKCE S256 verifier, refresh token rotation, and unit tests.",
        cwd: "/workspace/acme-auth-service",
        model: "gpt-6.2-sol",
        effort: "high",
        sandbox: "workspace-write",
        status: "idle",
        turnStatus: "completed",
        activeTurnId: null,
        lastTurnId: "turn_041",
        lastReplyPreview:
          "Implemented PKCE S256 verification and rotating refresh tokens across src/auth/pkce.ts and src/auth/sessionStore.ts. All 28 unit tests pass.",
        updatedAt: nowSec - 95,
        source: "appServer",
        archived: false,
        loaded: true,
        pendingRequestCount: 0,
        unreadInboxCount: 0,
      },
      {
        sessionId: reviewId,
        shortId: "10a00002",
        role: "review",
        roleLabel: "Review Session",
        isRoleBound: true,
        handoffFrom: `codex:${devId}`,
        name: "Independent Security Audit (read-only)",
        preview: "Audit PKCE replay protection, constant-time verifier check, and CSRF boundaries.",
        cwd: "/workspace/acme-auth-service",
        model: "gpt-6.2-astra",
        effort: "xhigh",
        sandbox: "read-only",
        status: "running",
        turnStatus: "inProgress",
        activeTurnId: "turn_042",
        lastTurnId: "turn_042",
        lastReplyPreview:
          "Auditing replay window on refresh token revocation and checking PKCE challenge length bounds…",
        updatedAt: nowSec - 12,
        source: "appServer",
        archived: false,
        loaded: true,
        pendingRequestCount: 0,
        unreadInboxCount: 1,
      },
      {
        sessionId: testId,
        shortId: "10a00003",
        role: "test",
        roleLabel: "Test Session",
        isRoleBound: true,
        name: "Integration & Regression Test Suite",
        preview: "Run end-to-end OAuth callback and token expiry regression tests.",
        cwd: "/workspace/acme-auth-service",
        model: "gpt-6.2-sol",
        effort: "high",
        sandbox: "workspace-write",
        status: "idle",
        turnStatus: "completed",
        activeTurnId: null,
        lastTurnId: "turn_039",
        lastReplyPreview: "42/42 integration tests green in 4.1s with 0 flaky retries.",
        updatedAt: nowSec - 320,
        source: "appServer",
        archived: false,
        loaded: false,
        pendingRequestCount: 0,
        unreadInboxCount: 0,
      },
    ],
    agyConversations: [
      {
        conversationId: agyArch,
        shortId: "20b00001",
        title: "Architect OAuth2 PKCE & Multi-Agent Plan",
        preview:
          "Coordinating backend implementation in Codex Dev, frontend callback UI in sibling AGY chat, and threat modeling in Claude Desktop.",
        updatedAt: nowSec - 30,
        runState: "idle",
        messageCount: 18,
      },
      {
        conversationId: agyUi,
        shortId: "20b00002",
        title: "Frontend Login Flow & Callback Handler (AGY Worker)",
        preview:
          "Received OpenAPI token schema via Hoshi Flow hook from agy:20b00001. Implementing /auth/callback and silent refresh banner.",
        updatedAt: nowSec - 55,
        runState: "idle",
        messageCount: 11,
      },
      {
        conversationId: agyDocs,
        shortId: "20b00003",
        title: "Release Notes & Migration Guide",
        preview:
          "Drafting migration notes for rotating refresh tokens and updating integration test fixtures.",
        updatedAt: nowSec - 420,
        runState: "idle",
        messageCount: 7,
      },
    ],
    pendingRequests: [],
    inbox: [
      {
        id: "msg_demo_2",
        seq: 12,
        createdAt: new Date(Date.now() - 45_000).toISOString(),
        direction: "codex_to_agy",
        source: "dynamic_tool",
        fromSessionId: devId,
        role: "dev",
        kind: "completed",
        title: "PKCE & refresh token rotation implemented",
        message:
          "Completed core implementation and 28 unit tests. Ready for independent read-only review on gpt-6.2-astra (xhigh).",
        files: ["src/auth/pkce.ts", "src/auth/sessionStore.ts", "test/pkce.test.ts"],
        suggestedNextAction: "Dispatch workflow task [review] and notify Frontend AGY chat.",
        read: false,
      },
      {
        id: "msg_demo_1",
        seq: 11,
        createdAt: new Date(Date.now() - 180_000).toISOString(),
        direction: "agy_to_codex",
        source: "orchestrator",
        fromSessionId: agyArch,
        role: "dev",
        kind: "handoff",
        title: "Handoff: agy:20b00001 → codex (dev)",
        message: "Dispatched OAuth2 PKCE spec and acceptance criteria to Codex Dev channel.",
        read: true,
      },
    ],
    peers: [
      {
        peerId: `agy:${agyArch}`,
        platform: "agy",
        sessionId: agyArch,
        shortId: "20b00001",
        title: "Architect OAuth2 PKCE & Multi-Agent Plan",
        cwd: "/workspace/acme-auth-service",
        workflowIds: ["wf_a7f3c210"],
        lastSeenAt: new Date(Date.now() - 10_000).toISOString(),
      },
      {
        peerId: `agy:${agyUi}`,
        platform: "agy",
        sessionId: agyUi,
        shortId: "20b00002",
        title: "Frontend Login Flow & Callback Handler",
        cwd: "/workspace/acme-web",
        workflowIds: ["wf_a7f3c210"],
        lastSeenAt: new Date(Date.now() - 25_000).toISOString(),
      },
      {
        peerId: "claude:desktop",
        platform: "claude",
        sessionId: "desktop",
        shortId: "desktop",
        title: "Claude Desktop (Threat Model & Architecture)",
        workflowIds: ["wf_a7f3c210"],
        lastSeenAt: new Date(Date.now() - 15_000).toISOString(),
      },
      {
        peerId: `codex:${devId}`,
        platform: "codex",
        sessionId: devId,
        shortId: "10a00001",
        role: "dev",
        title: "Codex Dev",
        workflowIds: ["wf_a7f3c210"],
        lastSeenAt: new Date(Date.now() - 40_000).toISOString(),
      },
    ],
    peerMessages: [
      {
        id: "pmsg_5",
        seq: 19,
        createdAt: new Date(Date.now() - 20_000).toISOString(),
        from: `agy:${agyArch}`,
        to: `agy:${agyUi}`,
        kind: "task",
        priority: "high",
        title: "Wire /auth/callback to finalized PKCE token endpoint",
        message:
          "Backend PKCE endpoint is merged in Codex Dev. Please update the frontend callback handler to send code_verifier and store the rotating refresh cookie. Reply once UI tests pass.",
        workflowId: "wf_a7f3c210",
        taskId: "frontend_ui",
        files: ["src/auth/pkce.ts", "openapi/auth.yaml"],
        deliveryStatus: "queued",
      },
      {
        id: "pmsg_4",
        seq: 18,
        createdAt: new Date(Date.now() - 50_000).toISOString(),
        from: "claude:desktop",
        to: "workflow:wf_a7f3c210",
        kind: "sync",
        priority: "normal",
        title: "Threat model signed off — enforce single-use auth codes",
        message:
          "Reviewed OAuth2 PKCE threat model in Claude Desktop. Confirmed S256 challenge requirement and 60s code TTL; added replay-detection test case to [test] task.",
        workflowId: "wf_a7f3c210",
        deliveryStatus: "delivered_hook",
      },
      {
        id: "pmsg_3",
        seq: 17,
        createdAt: new Date(Date.now() - 95_000).toISOString(),
        from: `codex:${devId}`,
        to: `agy:${agyArch}`,
        kind: "progress",
        priority: "high",
        title: "[wf_a7f3c210/implement] done: Core PKCE Implementation",
        message:
          "Task implement -> done (100%). Newly unblocked downstream tasks: review, test.",
        workflowId: "wf_a7f3c210",
        taskId: "implement",
        files: ["src/auth/pkce.ts", "src/auth/sessionStore.ts", "test/pkce.test.ts"],
        deliveryStatus: "read",
      },
      {
        id: "pmsg_2",
        seq: 16,
        createdAt: new Date(Date.now() - 160_000).toISOString(),
        from: `agy:${agyUi}`,
        to: `agy:${agyArch}`,
        kind: "reply",
        priority: "normal",
        title: "Re: Token response payload confirmation",
        message:
          "Confirmed! Frontend state store expects { accessToken, expiresIn, scope }. Ready to wire as soon as backend lands.",
        workflowId: "wf_a7f3c210",
        deliveryStatus: "read",
      },
    ],
    workflows: [
      {
        workflowId: "wf_a7f3c210",
        title: "Ship OAuth2 PKCE Auth Flow",
        goal: "Coordinate architecture (AGY + Claude Desktop), implementation (Codex Dev), frontend sync (AGY Worker), and independent audit (Codex Review + Test).",
        cwd: "/workspace/acme-auth-service",
        owner: `agy:${agyArch}`,
        participants: [`agy:${agyArch}`, `agy:${agyUi}`, `codex:${devId}`, `codex:${reviewId}`, "claude:desktop"],
        status: "active",
        createdAt: new Date(Date.now() - 600_000).toISOString(),
        updatedAt: new Date(Date.now() - 20_000).toISOString(),
        tasks: [
          {
            taskId: "plan",
            title: "Plan & Threat Model",
            description: "Finalize PKCE S256 spec and token rotation invariants across AGY & Claude Desktop.",
            stage: "plan",
            assignee: "claude:desktop",
            assigneePlatform: "claude",
            status: "done",
            progressPct: 100,
            resultSummary: "Signed off S256 PKCE + 60s single-use authorization code + rotating refresh token spec.",
            files: ["openapi/auth.yaml"],
            updatedAt: new Date(Date.now() - 360_000).toISOString(),
          },
          {
            taskId: "implement",
            title: "Core Backend Implementation",
            description: "Implement PKCE verifier, token rotation store, and unit test suite.",
            stage: "dev",
            assignee: `codex:${devId}`,
            assigneePlatform: "codex",
            role: "dev",
            model: "gpt-6.2-sol",
            effort: "high",
            dependsOn: ["plan"],
            status: "done",
            progressPct: 100,
            resultSummary: "Implemented PKCE S256 & refresh rotation; 28/28 unit tests passing.",
            files: ["src/auth/pkce.ts", "src/auth/sessionStore.ts", "test/pkce.test.ts"],
            updatedAt: new Date(Date.now() - 95_000).toISOString(),
          },
          {
            taskId: "review",
            title: "Independent Security Review",
            description: "Audit timing attacks, replay windows, and session revocation in read-only sandbox.",
            stage: "review",
            assignee: `codex:${reviewId}`,
            assigneePlatform: "codex",
            role: "review",
            model: "gpt-6.2-astra",
            effort: "xhigh",
            dependsOn: ["implement"],
            status: "in_progress",
            progressPct: 65,
            updatedAt: new Date(Date.now() - 12_000).toISOString(),
          },
          {
            taskId: "test",
            title: "E2E & Replay Regression Suite",
            description: "Run callback E2E flow and double-spend refresh token revocation checks.",
            stage: "test",
            assigneePlatform: "codex",
            role: "test",
            dependsOn: ["implement"],
            status: "pending",
            progressPct: 0,
            updatedAt: new Date(Date.now() - 95_000).toISOString(),
          },
          {
            taskId: "finalize",
            title: "Frontend Sync & Release Report",
            description: "Confirm AGY Frontend Worker callback wiring and publish release summary.",
            stage: "release",
            assignee: `agy:${agyArch}`,
            assigneePlatform: "agy",
            dependsOn: ["review", "test"],
            status: "pending",
            progressPct: 0,
            updatedAt: new Date(Date.now() - 600_000).toISOString(),
          },
        ],
      },
      {
        workflowId: "wf_b8e4d190",
        title: "Parallel Pre-Release Audit",
        goal: "Run correctness, privacy, and test coverage audits concurrently before tagging v0.4.0.",
        cwd: "/workspace/hoshi-flow",
        owner: `agy:${agyArch}`,
        participants: [`agy:${agyArch}`, "claude:desktop"],
        status: "active",
        createdAt: new Date(Date.now() - 1200_000).toISOString(),
        updatedAt: new Date(Date.now() - 300_000).toISOString(),
        tasks: [
          { taskId: "correctness", title: "Correctness & Logic Audit", stage: "review", role: "review", status: "done", progressPct: 100, updatedAt: new Date().toISOString() },
          { taskId: "security", title: "Security & Privacy Audit", stage: "review", role: "review", status: "done", progressPct: 100, updatedAt: new Date().toISOString() },
          { taskId: "tests", title: "Test Coverage & Execution", stage: "test", role: "test", status: "in_progress", progressPct: 50, updatedAt: new Date().toISOString() },
          { taskId: "synthesize", title: "Consolidate Audit Findings", stage: "summary", assignee: `agy:${agyArch}`, dependsOn: ["correctness", "security", "tests"], status: "pending", progressPct: 0, updatedAt: new Date().toISOString() },
        ],
      },
    ],
    models: [
      { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "high" },
      { id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2 Astra", isDefault: false, supportedReasoningEfforts: ["medium", "high", "xhigh"], defaultReasoningEffort: "xhigh" },
      { id: "gpt-6-astra", model: "gpt-6-astra", displayName: "GPT-6 Astra", isDefault: false, supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "high" },
    ],
    modelDefaultEfforts: {
      "gpt-6.2-astra": "xhigh",
      "gpt-6.2-sol": "high",
    },
    roleDefaults: {},
    uiLocale: "en",
  };

  const transcript = {
    sessionId: devId,
    role: "dev",
    name: "Implement OAuth2 PKCE + Token Rotation",
    cwd: "/workspace/acme-auth-service",
    model: "gpt-6.2-sol",
    effort: "high",
    status: "idle",
    turns: [
      {
        turnId: "turn_041_pkce",
        status: "completed",
        startedAt: nowSec - 140,
        completedAt: nowSec - 95,
        durationMs: 45_000,
        userMessages: [
          "Implement OAuth2 PKCE S256 verification and rotating refresh token storage per workflow wf_a7f3c210. Report completion via update_workflow_task and notify Frontend AGY chat.",
        ],
        agentMessages: [
          "Implemented constant-time PKCE S256 verifier validation and single-use rotating refresh tokens with automatic reuse detection.\n\n- Added `verifyPkceChallenge()` and 60s code TTL in `src/auth/pkce.ts`\n- Added atomic rotation + family revocation in `src/auth/sessionStore.ts`\n- Reported task completion to `wf_a7f3c210/implement`, unblocking `review` and `test`.",
        ],
        commands: [
          { id: "cmd_1", command: "npm run typecheck && npm test", cwd: "/workspace/acme-auth-service", status: "completed", exitCode: 0, durationMs: 3120 },
        ],
        fileChanges: [
          { id: "fc_1", status: "completed", paths: ["src/auth/pkce.ts", "src/auth/sessionStore.ts", "test/pkce.test.ts"] },
        ],
        error: null,
      },
    ],
    pendingRequests: [],
    inboxMessages: dashboard.inbox,
  };

  return { dashboard, transcript };
}

function buildHarnessHtml({ tab, theme, locale, openAgyPeer }) {
  const { dashboard, transcript } = createShowcaseData();
  dashboard.uiLocale = locale;
  const payloadJson = JSON.stringify({ dashboard, transcript, tab, theme, locale, openAgyPeer })
    .replaceAll("</script", "<\\/script");

  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: ${theme === "dark" ? "#0f131a" : "#f8fafc"}; }
    iframe { border: 0; width: 100vw; height: 100vh; display: block; }
  </style>
</head>
<body>
  <iframe id="app-frame" src="/app.html"></iframe>
  <script>
    const CFG = ${payloadJson};
    const frame = document.getElementById("app-frame");
    let activated = false;

    function activateTab() {
      if (activated) return;
      activated = true;
      setTimeout(() => {
        try {
          const doc = frame.contentDocument;
          if (!doc) return;
          doc.documentElement.setAttribute("data-theme", CFG.theme);
          const tabBtn = doc.querySelector('[data-tab="' + CFG.tab + '"]');
          if (tabBtn) tabBtn.click();
          if (CFG.openAgyPeer && CFG.tab === "agy") {
            setTimeout(() => {
              const toggle = doc.querySelector("[data-agy-peer-toggle]");
              if (toggle) toggle.click();
              const titleIn = doc.querySelector("[data-agy-peer-title]");
              const msgIn = doc.querySelector("[data-agy-peer-msg]");
              if (titleIn) titleIn.value = "Sync OpenAPI auth schema";
              if (msgIn) msgIn.value = "PKCE backend landed in Codex Dev — ready to wire /auth/callback!";
            }, 150);
          }
        } catch (err) {
          console.error(err);
        }
      }, 450);
    }

    window.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: (msg.params && msg.params.protocolVersion) || "2026-01-26",
            hostInfo: { name: "hoshi-flow-preview", version: "0.4.0" },
            hostCapabilities: { message: {}, updateModelContext: {} },
            hostContext: { theme: CFG.theme, locale: CFG.locale },
          },
        }, "*");
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        activateTab();
        return;
      }

      if (msg.method === "tools/call") {
        const name = msg.params && msg.params.name;
        let sc = {};
        if (name === "app_get_dashboard_state") sc = CFG.dashboard;
        else if (name === "app_get_session_transcript") sc = CFG.transcript;
        else if (name === "app_set_ui_preferences") sc = { locale: CFG.locale };
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "ok" }],
            structuredContent: sc,
          },
        }, "*");
        return;
      }

      if (msg.id !== undefined) {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      }
    });
  </script>
</body>
</html>`;
}

function buildIconHtml() {
  const svg = fs.readFileSync(logoSvgPath, "utf8");
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  return `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;background:transparent">
  <canvas id="c" width="256" height="256"></canvas>
  <script>
    const img = new Image();
    img.onload = async () => {
      const ctx = document.getElementById("c").getContext("2d");
      ctx.clearRect(0, 0, 256, 256);
      ctx.drawImage(img, 0, 0, 256, 256);
      const dataUrl = document.getElementById("c").toDataURL("image/png");
      await fetch("/save-icon", { method: "POST", body: dataUrl });
      document.title = "ICON_DONE";
    };
    img.src = ${JSON.stringify(svgDataUrl)};
  </script>
</body>
</html>`;
}

async function captureUrl(browserBin, url, outPath, width, height, transparent = false) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-shot-"));
  try {
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--disable-extensions",
      "--disable-background-networking",
      "--hide-scrollbars",
      `--user-data-dir=${profileDir}`,
      `--window-size=${width},${height}`,
      "--force-device-scale-factor=2",
      "--virtual-time-budget=4500",
      ...(transparent ? ["--default-background-color=00000000"] : []),
      `--screenshot=${outPath}`,
      url,
    ];
    await new Promise((resolve, reject) => {
      const child = spawn(browserBin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Browser screenshot timed out for ${url}: ${stderr.slice(0, 300)}`));
      }, 25_000);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(outPath)) {
          resolve();
        } else {
          reject(
            new Error(`Browser exited with code ${code} for ${url}: ${stderr.slice(0, 400)}`),
          );
        }
      });
    });
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

async function main() {
  if (!fs.existsSync(appHtmlPath)) {
    throw new Error(`Missing ${appHtmlPath}. Run "npm run build" first.`);
  }
  const browserBin = findBrowser();
  const appHtml = fs.readFileSync(appHtmlPath, "utf8");
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const iconPngOutPath = path.join(rootDir, "assets", "icon.png");
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/save-icon") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const b64 = raw.replace(/^data:image\/png;base64,/, "");
        fs.writeFileSync(iconPngOutPath, Buffer.from(b64, "base64"));
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    if (reqUrl.pathname === "/app.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(appHtml);
      return;
    }
    if (reqUrl.pathname === "/icon.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildIconHtml());
      return;
    }
    if (reqUrl.pathname === "/preview") {
      const tab = reqUrl.searchParams.get("tab") || "all";
      const theme = reqUrl.searchParams.get("theme") || "dark";
      const locale = reqUrl.searchParams.get("locale") || "en";
      const openAgyPeer = reqUrl.searchParams.get("openAgyPeer") === "1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHarnessHtml({ tab, theme, locale, openAgyPeer }));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Render crisp 256x256 transparent assets/icon.png via canvas export.
    const tmpIconShot = path.join(os.tmpdir(), `hoshi-flow-icon-${process.pid}.png`);
    try {
      await captureUrl(browserBin, `${base}/icon.html`, tmpIconShot, 300, 300, true);
    } finally {
      fs.rmSync(tmpIconShot, { force: true });
    }
    if (!fs.existsSync(iconPngOutPath)) {
      throw new Error("Failed to render assets/icon.png");
    }
    console.log(`[OK] Captured assets/icon.png (${(fs.statSync(iconPngOutPath).size / 1024).toFixed(1)} KiB)`);

    if (process.argv.includes("--icon-only")) {
      return;
    }

    const shots = [
      {
        name: "docs/screenshots/console-sessions.png",
        url: `${base}/preview?tab=all&theme=dark&locale=en`,
        outPath: path.join(screenshotsDir, "console-sessions.png"),
        width: 1180,
        height: 720,
      },
      {
        name: "docs/screenshots/console-workflows.png",
        url: `${base}/preview?tab=workflows&theme=dark&locale=en`,
        outPath: path.join(screenshotsDir, "console-workflows.png"),
        width: 1180,
        height: 760,
      },
      {
        name: "docs/screenshots/console-peer-bus.png",
        url: `${base}/preview?tab=inbox&theme=dark&locale=en`,
        outPath: path.join(screenshotsDir, "console-peer-bus.png"),
        width: 1180,
        height: 760,
      },
      {
        name: "docs/screenshots/console-agy-peers.png",
        url: `${base}/preview?tab=agy&theme=light&locale=zh-TW&openAgyPeer=1`,
        outPath: path.join(screenshotsDir, "console-agy-peers.png"),
        width: 1180,
        height: 720,
      },
      {
        name: "docs/screenshots/console-settings.png",
        url: `${base}/preview?tab=settings&theme=dark&locale=en`,
        outPath: path.join(screenshotsDir, "console-settings.png"),
        width: 1180,
        height: 740,
      },
    ];

    for (const s of shots) {
      await captureUrl(browserBin, s.url, s.outPath, s.width, s.height, Boolean(s.transparent));
      const kb = (fs.statSync(s.outPath).size / 1024).toFixed(1);
      console.log(`[OK] Captured ${s.name} (${kb} KiB)`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error("[ERROR]", err);
  process.exit(1);
});
