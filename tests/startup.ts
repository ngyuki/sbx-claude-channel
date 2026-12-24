// MCP サーバーが起動して応答するかを、サンドボックスと API を使わずに確かめる
// usage: node tests/startup.ts
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serverPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
// サンドボックス名の自動判定に頼らないよう、名前を決めておく
const sandbox = "startup-test";
const tmp = mkdtempSync(join(tmpdir(), "sbx-channel-startup-"));
let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
}
const text = (r: any) => String(r.content?.[0]?.text ?? "");

// 本物の sbx を呼ばないよう、失敗するだけの偽の sbx を PATH の先頭に置く。作業ファイルも一時ディレクトリに置く
writeFileSync(join(tmp, "sbx"), "#!/bin/sh\necho 'fake sbx: sandbox not found' >&2\nexit 125\n", { mode: 0o755 });
const env = { ...(process.env as Record<string, string>), SBX_CHANNEL_SANDBOX: sandbox, XDG_STATE_HOME: join(tmp, "state"), PATH: `${tmp}:${process.env.PATH}` };

const client = new Client({ name: "startup", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: "ignore" }));

// 1. MCP サーバーとして応答する
const info = client.getServerVersion();
check("server version", info?.name === "sbx-claude-channel" && info?.version === version, `${info?.name} ${info?.version}`);
const tools = (await client.listTools()).tools.map((t) => t.name);
check("tools listed", ["start", "send", "wait", "history", "status", "stop"].every((n) => tools.includes(n)), tools.join(","));
const status = JSON.parse(text(await client.callTool({ name: "status", arguments: {} })));
check("status", status.sandbox === sandbox && Array.isArray(status.peers), JSON.stringify(status));

// 2. 起動していないピアへの send / wait はエラーになり、history は空で返る
const send: any = await client.callTool({ name: "send", arguments: { content: "hi" } });
check("send before start fails", send.isError === true && text(send).includes("is not started"), text(send));
const wait: any = await client.callTool({ name: "wait", arguments: { wait_seconds: 0 } });
check("wait before start fails", wait.isError === true, text(wait));
const history: any = await client.callTool({ name: "history", arguments: {} });
check("history before start is empty", !history.isError && JSON.parse(text(history)).untrusted_peer_messages.length === 0, text(history));

// 3. start は sbx の呼び出しまでたどり着き、その失敗をエラーで返す（ペインは開かない）
const start: any = await client.callTool({ name: "start", arguments: { name: "startup-test" } });
check("start reports the sbx failure", start.isError === true && text(start).includes("failed to prepare sandbox") && text(start).includes("fake sbx"), text(start));
const after = JSON.parse(text(await client.callTool({ name: "status", arguments: {} })));
check("failed start leaves no peer", after.peers.length === 0);

await client.close();
rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
