// clone モードのサンドボックスで、変更の受け取りと、サンドボックスの再起動後の再開を確かめる
//
// usage: node experiments/clone-mode.ts SANDBOX REPO [cwd|no-cwd]
//
// REPO は clone 元のリポジトリ（ホストの絶対パス）。main ブランチから作ったサンドボックスを使う
// サンドボックスを sbx stop で止めるので、検証専用のものを使う。API の利用料がかかる
// no-cwd では start の cwd を省く。ピアのペインを開くので、tmux の中で実行する
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [sandbox, repo, mode = "cwd"] = process.argv.slice(2);
if (!sandbox || !repo || (mode !== "cwd" && mode !== "no-cwd")) {
    console.error("usage: node experiments/clone-mode.ts SANDBOX REPO [cwd|no-cwd]");
    process.exit(2);
}
let failures = 0;
function check(label: string, ok: boolean, detail: unknown = ""): void {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}
const host = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    env: { ...(process.env as Record<string, string>), SBX_CHANNEL_SANDBOX: sandbox },
    stderr: "inherit",
});
const client = new Client({ name: "clone-mode", version: "0.0.0" });
await client.connect(transport);
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const r: any = await client.callTool({ name, arguments: { name: "clone-mode", ...args } }, undefined, { timeout: 300_000 });
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
}
async function ask(content: string): Promise<string> {
    const s = await call("send", { content });
    if (s.error) return s.error;
    const r = await call("wait", { wait_seconds: 240 });
    return r.error ?? (r.untrusted_peer_messages as { untrusted_content: string }[]).map((m) => m.untrusted_content).join("\n");
}

const file = `clone-mode-channel-${Date.now()}.txt`;
const before = host("git", "-C", repo, "status", "--short");
let r = await call("start", { ...(mode === "cwd" ? { cwd: repo } : {}), model: "sonnet" });
check(`start (${mode})`, !r.error && r.connected === true, r.error ?? { cwd: r.cwd, approval: r.approval, connected: r.connected });
if (r.error) process.exit(1);
let out = await ask(`合言葉は「ぶどう」です。覚えてください。${file} に hello と書いて、main ブランチのまま git commit してください。終わったら git rev-parse HEAD の結果だけを答えてください。`);
check("commit in the clone", /[0-9a-f]{40}/.test(out), out);
check("host working tree is unchanged", !existsSync(`${repo}/${file}`) && host("git", "-C", repo, "status", "--short") === before);
host("git", "-C", repo, "fetch", `sandbox-${sandbox}`);
const fetched = host("git", "-C", repo, "show", `refs/remotes/sandbox-${sandbox}/main:${file}`);
check("commit is fetched from the host", fetched === "hello", fetched);

// 割り込みと、その後の会話
await call("send", { content: "Bash で `sleep 60` をフォアグラウンドで実行し、終わったら報告してください。" });
const waiting = call("wait", { wait_seconds: 60 });
await new Promise((res) => setTimeout(res, 12_000));
await call("interrupt");
r = await waiting;
check("interrupt ends the wait", r.ended === "interrupted", r.error ?? r.ended);
out = await ask("合言葉だけを答えてください。");
check("conversation continues after interrupt", out.includes("ぶどう"), out);

await call("stop");
host("sbx", "stop", sandbox);
r = await call("start", { resume_last: true, model: "sonnet" });
check("resume after sbx stop", !r.error && r.connected === true, r.error ?? r.cwd);
out = await ask(`合言葉と、${file} の中身を答えてください。`);
check("conversation and clone are kept", out.includes("ぶどう") && out.includes("hello"), out);
await call("stop");
await client.close();
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
