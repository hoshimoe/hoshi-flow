import { describe, expect, it } from "vitest";
import { JsonRpcError, JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";

const FAKE_SERVER_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake/1.0", codexHome: "/tmp", platformFamily: "windows", platformOs: "windows" } });
  } else if (msg.method === "echo") {
    send({ id: msg.id, result: { echoed: msg.params } });
  } else if (msg.method === "fail") {
    send({ id: msg.id, error: { code: -32001, message: "boom" } });
  } else if (msg.method === "trigger_server_req") {
    // Emit a server-initiated request back to the client and forward its answer.
    const origId = msg.id;
    rl.once("line", (replyLine) => {
      const reply = JSON.parse(replyLine);
      send({ id: origId, result: { clientReply: reply.result, clientError: reply.error } });
    });
    send({ id: "srv-1", method: "item/tool/call", params: { tool: "ping", arguments: { x: 42 } } });
  } else if (msg.method === "emit_notif") {
    send({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_1" } } });
    send({ id: msg.id, result: { ok: true } });
  }
});
`;

describe("JsonRpcStdioTransport", () => {
  it("handles requests, errors, notifications, server requests, and clean close", async () => {
    const transport = new JsonRpcStdioTransport({
      command: process.execPath,
      args: ["-e", FAKE_SERVER_SCRIPT],
      defaultTimeoutMs: 5000,
    });

    const notifications: Array<{ method: string; params?: unknown }> = [];
    transport.on("notification", (n) => notifications.push(n));

    transport.setServerRequestHandler(async (req) => {
      if (req.method === "item/tool/call") {
        return { contentItems: [{ type: "inputText", text: "pong" }], success: true };
      }
      throw new JsonRpcError(-32601, "unsupported");
    });

    transport.start();
    try {
      const init = await transport.request<{ userAgent: string }>("initialize", {});
      expect(init.userAgent).toBe("fake/1.0");

      const echoed = await transport.request<{ echoed: { hello: string } }>("echo", {
        hello: "world",
      });
      expect(echoed.echoed.hello).toBe("world");

      await expect(transport.request("fail")).rejects.toThrow("boom");

      await transport.request("emit_notif");
      expect(notifications).toHaveLength(1);
      expect(notifications[0].method).toBe("turn/started");

      const srvRoundtrip = await transport.request<{
        clientReply: { success: boolean; contentItems: Array<{ text: string }> };
      }>("trigger_server_req");
      expect(srvRoundtrip.clientReply.success).toBe(true);
      expect(srvRoundtrip.clientReply.contentItems[0].text).toBe("pong");
    } finally {
      await transport.close();
    }

    expect(transport.isRunning).toBe(false);
  });
});
