import { runAgyBridgeServer } from "./agyMcpServer.js";

void runAgyBridgeServer().catch((err) => {
  process.stderr.write(`[codex-bridge] Fatal startup error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
