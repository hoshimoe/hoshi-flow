import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";

// Opt-in integration check. Isolate the real CLI from the user's login.
// account/read only inspects the local auth mode. No model requests or real keys.
const binary = process.env.HOSHI_FLOW_TEST_CODEX_BIN;
it.skipIf(!binary)("reloads the real app-server login in an isolated CODEX_HOME", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hf-real-login-"));
  vi.stubEnv("CODEX_HOME", home);
  const auth = path.join(home, "auth.json");
  fs.writeFileSync(path.join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n');
  let transport: JsonRpcStdioTransport;
  const client = new CodexAppServerClient({
    binaryPath: binary,
    transportFactory: (command) => {
      const env = { ...process.env, CODEX_HOME: home };
      for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_THREAD_ID", "CODEX_SESSION_ID"]) {
        delete (env as NodeJS.ProcessEnv)[key];
      }
      transport = new JsonRpcStdioTransport({
        command, args: ["app-server", "--listen", "stdio://"], cwd: home, env,
      });
      return transport;
    },
  });
  const inspect = () => client.withCurrentLogin(() => false, async () => {
    const result = await transport.request<{ account: { type: string } | null }>(
      "account/read", { refreshToken: false },
    );
    return { pid: client.pid, type: result.account?.type ?? "signedOut" };
  });
  try {
    const initial = await inspect();
    expect(initial.type).toBe("signedOut");
    fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: "local-nonfunctional-test-placeholder" }));
    const next = await inspect();
    expect(next.type).toBe("apiKey");
    expect(next.pid).not.toBe(initial.pid);
    expect(await inspect()).toEqual(next);
    fs.unlinkSync(auth);
    const final = await inspect();
    expect(final.type).toBe("signedOut");
    expect(final.pid).not.toBe(next.pid);
  } finally {
    await client.close();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
