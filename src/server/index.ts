// Entrypoint router for CLI / direct execution.
import { runAgyBridgeServer } from "./agyMcpServer.js";
import { runCodexReverseStdioServer } from "./codexReverseStdio.js";

const mode = process.argv[2] ?? "agy-server";

if (mode === "codex-reverse-mcp") {
  void runCodexReverseStdioServer();
} else {
  void runAgyBridgeServer();
}
