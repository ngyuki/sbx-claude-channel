// MCP サーバーが起動して応答するかを、サンドボックスと API を使わずに確かめる（CI でも動かす）
// usage: node tests/startup.ts [SERVER_SCRIPT]
// SERVER_SCRIPT を省くと src/main.ts を使う。バンドルした 1 ファイルを確かめるときに渡す
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const serverPath = process.argv[2] ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));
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

// 本物の sbx を呼ばないよう、偽の sbx を PATH の先頭に置く。作業ファイルも一時ディレクトリに置く
// 偽の sbx は、ls --format json ではマウントの一覧（ws とファイル 1 つ）を返す。それ以外は、sbx-ok が無ければ失敗する
// sbx-ok があれば成功し、root で呼ばれたとき（channel.py の配置）は stdin を installed.py に保存する
const ws = join(tmp, "ws");
mkdirSync(ws);
writeFileSync(join(tmp, "ls.json"), JSON.stringify([{ name: sandbox, mounts: [`${ws}:${ws}`, `${join(tmp, "f")}:/home/agent/f:ro`] }]));
writeFileSync(join(tmp, "sbx"), [
    "#!/bin/sh",
    `if [ "$1" = ls ]; then cat '${tmp}/ls.json'; exit 0; fi`,
    `[ -f '${tmp}/sbx-ok' ] || { echo 'fake sbx: sandbox not found' >&2; exit 125; }`,
    `for a in "$@"; do if [ "$a" = root ]; then cat > '${tmp}/installed.py'; exit 0; fi; done`,
    "exit 0",
    "",
].join("\n"), { mode: 0o755 });
// tmux の外として動かし、start がペインを開く手前で止まるようにする
const env: Record<string, string> = { ...(process.env as Record<string, string>), SBX_CHANNEL_SANDBOX: sandbox, XDG_STATE_HOME: join(tmp, "state"), PATH: `${tmp}:${process.env.PATH}` };
delete env.TMUX;
delete env.TMUX_PANE;

console.log(`server: ${serverPath} (node ${process.version})`);

const client = new Client({ name: "startup", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: "ignore" }));

// 1. MCP サーバーとして応答する
const info = client.getServerVersion();
check("server version", info?.name === "sbx-claude-channel" && info?.version === version, `${info?.name} ${info?.version}`);
const tools = (await client.listTools()).tools.map((t) => t.name);
check("tools listed", ["start", "send", "wait", "interrupt", "history", "status", "stop"].every((n) => tools.includes(n)), tools.join(","));
const status = JSON.parse(text(await client.callTool({ name: "status", arguments: {} })));
check("status", status.sandbox === sandbox && Array.isArray(status.peers), JSON.stringify(status));

// 2. 起動していないピアへの send / wait / interrupt はエラーになり、history は空で返る
const send: any = await client.callTool({ name: "send", arguments: { content: "hi" } });
check("send before start fails", send.isError === true && text(send).includes("is not started"), text(send));
const wait: any = await client.callTool({ name: "wait", arguments: { wait_seconds: 0 } });
check("wait before start fails", wait.isError === true, text(wait));
const interrupt: any = await client.callTool({ name: "interrupt", arguments: {} });
check("interrupt before start fails", interrupt.isError === true && text(interrupt).includes("is not started"), text(interrupt));
const history: any = await client.callTool({ name: "history", arguments: {} });
check("history before start is empty", !history.isError && JSON.parse(text(history)).untrusted_peer_messages.length === 0, text(history));

// 3. start は sbx の呼び出しまでたどり着き、その失敗をエラーで返す（ペインは開かない）
const start: any = await client.callTool({ name: "start", arguments: { name: "startup-test" } });
check("start reports the sbx failure", start.isError === true && text(start).includes("failed to prepare sandbox") && text(start).includes("fake sbx"), text(start));
const after = JSON.parse(text(await client.callTool({ name: "status", arguments: {} })));
check("failed start leaves no peer", after.peers.length === 0);

// 3b. cwd がマウントの外ならエラーにする。中なら、この確認を通って sbx の準備まで進む
const outside: any = await client.callTool({ name: "start", arguments: { name: "startup-test", cwd: tmp } });
check("start rejects cwd outside the mounts", outside.isError === true && text(outside).includes("is not inside a directory mounted") && text(outside).includes(`(mounted: ${ws})`), text(outside));
const inside: any = await client.callTool({ name: "start", arguments: { name: "startup-test", cwd: join(ws, "sub") } });
check("start accepts cwd inside the mounts", inside.isError === true && text(inside).includes("failed to prepare sandbox"), text(inside));

// 3c. clone モードでは、clone 元と同じパス（クローンの場所）の中を受け付け、読み取り専用の clone 元のマウントは受け付けない
const lsJson = readFileSync(join(tmp, "ls.json"), "utf8");
writeFileSync(join(tmp, "ls.json"), JSON.stringify([{ name: sandbox, mounts: [`${ws}:/run/sandbox/source:ro`] }]));
const inClone: any = await client.callTool({ name: "start", arguments: { name: "startup-test", cwd: join(ws, "sub") } });
check("start accepts cwd inside the clone", inClone.isError === true && text(inClone).includes("failed to prepare sandbox"), text(inClone));
for (const cwd of [tmp, "/run/sandbox/source"]) {
    const r: any = await client.callTool({ name: "start", arguments: { name: "startup-test", cwd } });
    check(`start rejects cwd outside the clone (${cwd === tmp ? "outside" : "clone source"})`, r.isError === true && text(r).includes(`(mounted: ${ws})`), text(r));
}
writeFileSync(join(tmp, "ls.json"), lsJson);

// 4. sbx が成功すると、start は channel.py をサンドボックスに送ってから、tmux の外なのでペインを開けずに止まる
//    送られた中身が peer/channel.py と同じことを確かめる（バンドルでは埋め込んだ文字列が送られる）
writeFileSync(join(tmp, "sbx-ok"), "");
const start2: any = await client.callTool({ name: "start", arguments: { name: "startup-test" } });
check("start stops before opening a pane outside tmux", start2.isError === true && text(start2).includes("not running inside tmux"), text(start2));
const expected = readFileSync(new URL("../peer/channel.py", import.meta.url), "utf8");
const installed = existsSync(join(tmp, "installed.py")) ? readFileSync(join(tmp, "installed.py"), "utf8") : "";
check("channel.py sent to the sandbox", installed === expected, `${installed.length} bytes`);

await client.close();

// 5. スキルを配る。2026-07-28 のクライアントから、一覧と SKILL.md の中身が見える。--no-skills では機能を宣言しない
const skillText = readFileSync(new URL("../skills/sbx-claude-channel/SKILL.md", import.meta.url), "utf8");
for (const args of [[], ["--no-skills"]]) {
    const modern = new Client({ name: "startup", version: "0.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await modern.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, ...args], env: env, stderr: "ignore" }));
    const label = args.join(" ") || "default";
    const declared = Boolean(modern.getServerCapabilities()?.extensions?.["io.modelcontextprotocol/skills"]);
    check(`skills extension (${label})`, declared === (args.length === 0), `declared=${declared}`);
    if (declared) {
        const { skills } = await new SkillsClient(modern).list();
        check("one skill listed", skills.length === 1 && skills[0].frontmatter.name === "sbx-claude-channel", skills.map((s) => s.uri).join(","));
        const content: any = (await modern.readResource({ uri: skills[0].uri })).contents[0];
        check("skill content", content.text === skillText, `${content.text?.length} chars`);
    }
    const r: any = await modern.callTool({ name: "status", arguments: {} });
    check(`status over 2026-07-28 (${label})`, !r.isError);
    await modern.close();
}

// 6. --version はバージョンだけを出す。知らない引数は usage を出して終わる
const ver = spawnSync(process.execPath, [serverPath, "--version"], { timeout: 5000, encoding: "utf8" });
check("--version", ver.status === 0 && ver.stdout === `${version}\n` && ver.stderr === "", JSON.stringify(ver.stdout));
const unknown = spawnSync(process.execPath, [serverPath, "--nope"], { timeout: 5000, encoding: "utf8" });
check("unknown option prints usage", unknown.status === 2 && unknown.stderr.includes("usage:") && unknown.stdout === "", unknown.stderr.split("\n")[0]);

// 7. SDK が接続を閉じたら（ここでは、受信バッファの上限を超えるデータ）、stdin が開いたままでも終わる
const oversized = spawn(process.execPath, [serverPath], { env: env, stdio: ["pipe", "ignore", "ignore"] });
oversized.stdin.on("error", () => {});
oversized.stdin.write("x".repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1));
const exited = await Promise.race([
    new Promise<boolean>((resolve) => oversized.once("exit", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
]);
check("exits when the connection is closed", exited);
oversized.kill("SIGKILL");

rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
