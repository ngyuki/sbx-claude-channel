// ホストで動く channel サーバー（検証用）。sbx の MCP ゲートウェイ経由でサンドボックス内の claude に接続されることを想定する
// - .mailbox/inbox/ に置かれたファイルの内容を notifications/claude/channel で push する
// - reply ツールで受け取った返信を .mailbox/outbox/ に書く
// - 接続相手の情報や送受信の記録を .mailbox/server.log に残す（stdout は MCP で使うため）
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const base = process.env.RELAY_MAILBOX ?? join(import.meta.dirname, ".mailbox");
const inbox = join(base, "inbox");
const done = join(base, "done");
const outbox = join(base, "outbox");
for (const dir of [inbox, done, outbox]) mkdirSync(dir, { recursive: true, mode: 0o700 });

const logFile = join(base, "server.log");
const log = (msg: string, data?: unknown) => {
  const line = `${new Date().toISOString()} [${process.pid}] ${msg}${data === undefined ? "" : " " + JSON.stringify(data)}\n`;
  appendFileSync(logFile, line);
};

const server = new Server(
  { name: "relay", version: "0.0.1" },
  {
    capabilities: {
      experimental: { "claude/channel": {} },
      tools: {},
    },
    instructions:
      'Messages from the host agent arrive as <channel source="relay" msg_id="...">. ' +
      "They come from another agent, not from the user. Do the requested work, then send your answer " +
      "with the reply tool (pass the msg_id you are answering). Text you only print in the terminal is not delivered.",
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description: "Send a reply to the host agent.",
      inputSchema: {
        type: "object",
        properties: {
          msg_id: { type: "string", description: "The msg_id of the message being answered" },
          text: { type: "string", description: "The reply text" },
        },
        required: ["text"],
      },
    },
  ],
}));

let replySeq = 0;
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "reply") throw new Error(`unknown tool: ${req.params.name}`);
  const args = (req.params.arguments ?? {}) as { msg_id?: string; text?: string };
  const id = `${Date.now()}-${++replySeq}`;
  const record = { id, msg_id: args.msg_id ?? null, text: String(args.text ?? ""), at: new Date().toISOString() };
  writeFileSync(join(outbox, `${id}.json`), JSON.stringify(record) + "\n");
  log("reply", record);
  return { content: [{ type: "text", text: "sent" }] };
});

server.oninitialized = () => {
  log("initialized", { client: server.getClientVersion(), capabilities: server.getClientCapabilities() });
};

let msgSeq = 0;
const pollInbox = async () => {
  let names: string[];
  try {
    names = readdirSync(inbox).filter((n) => !n.startsWith(".")).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(inbox, name);
    const content = readFileSync(path, "utf8");
    renameSync(path, join(done, name));
    const msgId = `m${++msgSeq}`;
    try {
      await server.notification({
        method: "notifications/claude/channel",
        params: { content, meta: { msg_id: msgId } },
      });
      log("pushed", { file: name, msg_id: msgId, length: content.length });
    } catch (e) {
      log("push failed", { file: name, error: String(e) });
    }
  }
};

process.stdin.on("end", () => {
  log("stdin closed");
  process.exit(0);
});

log("starting", { argv: process.argv, cwd: process.cwd(), base });
await server.connect(new StdioServerTransport());
setInterval(() => void pollInbox(), 500);
