// ホスト側のメールボックス（src/mailbox.ts）とサンドボックス側の channel サーバー（peer/channel.py）を、
// サンドボックスを使わずにホストのローカルの socat でつないで確かめる（API も使わない）
// usage: node tests/mailbox.ts
// 必要なもの: python3、socat
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Mailbox, readHistory } from "../src/mailbox.ts";
import { peerPaths } from "../src/paths.ts";

const channelPy = fileURLToPath(new URL("../peer/channel.py", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "sbx-channel-mailbox-"));
const runDir = join(tmp, "run");
const peerState = join(tmp, "peer-state");
const name = "test";
const sock = join(runDir, `${name}.sock`);
const paths = peerPaths("local-test", name, join(tmp, "state"));

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 10_000): Promise<boolean> {
    const t0 = Date.now();
    while (!cond()) {
        if (Date.now() - t0 > timeoutMs) return false;
        await sleep(50);
    }
    return true;
}

// ホスト側。sbx exec の代わりにローカルの socat を使う
mkdirSync(runDir, { recursive: true });
const newMailbox = () =>
    new Mailbox({
        paths,
        ackWaitMs: 2000,
        respawnDelayMs: 200,
        spawnTunnel: () => spawn("socat", ["STDIO", `UNIX-LISTEN:${sock},unlink-early,mode=600`], { stdio: ["pipe", "pipe", "pipe"] }),
    });

// サンドボックス側。claude の代わりに MCP クライアントとして channel.py を動かし、push を記録する
interface PeerClient {
    client: Client;
    pushes: { content: string; meta: Record<string, string> }[];
}
async function startPeer(): Promise<PeerClient> {
    const client = new Client({ name: "mailbox-test", version: "0.0.0" });
    const pushes: PeerClient["pushes"] = [];
    client.fallbackNotificationHandler = async (n) => {
        if (n.method === "notifications/claude/channel") pushes.push(n.params as any);
    };
    await client.connect(new StdioClientTransport({
        command: "python3",
        args: [channelPy],
        env: { ...(process.env as Record<string, string>), SBX_CHANNEL_NAME: name, SBX_CHANNEL_RUN_DIR: runDir, SBX_CHANNEL_STATE_DIR: peerState },
        stderr: "inherit",
    }));
    return { client, pushes };
}
async function peerSend(p: PeerClient, args: Record<string, unknown>): Promise<any> {
    const r: any = await p.client.callTool({ name: "send", arguments: args });
    return { isError: Boolean(r.isError), ...JSON.parse(r.content?.[0]?.text ?? "{}") };
}

let host = newMailbox();
host.start();

// 1. ピアがいない間に送ったものは保存され、つながったら届く
const offline = await host.send("hello while offline");
check("send while offline is queued", offline.delivered === false);
let peer = await startPeer();
check("peer connects", await host.waitConnected(10_000));
check("queued message is pushed after connect", await until(() => peer.pushes.some((p) => p.content === "hello while offline")));
check("queued message is acknowledged", await until(() => host.counts().unacknowledged === 0));

// 2. つながっていれば delivered
const online = await host.send("second", "p000000000000");
check("send while online is delivered", online.delivered === true);
const pushed = peer.pushes.find((p) => p.content === "second");
check("push carries msg_id and in_reply_to", pushed?.meta.msg_id === online.msg_id && pushed?.meta.in_reply_to === "p000000000000", JSON.stringify(pushed?.meta));

// 3. wait（final）は done か question まで待ち、それまでの progress もまとめて返す
const progress = await peerSend(peer, { content: "working", status: "progress" });
check("peer send progress delivered", progress.status === "delivered", JSON.stringify(progress));
const waitFinal = host.wait(5000, "final");
await sleep(300);
await peerSend(peer, { content: "finished", status: "done", in_reply_to: online.msg_id });
const r3 = await waitFinal;
check("wait final returns progress and done", r3.final && !r3.timed_out && r3.messages.map((m) => m.content).join(",") === "working,finished", JSON.stringify(r3.messages.map((m) => [m.status, m.content])));
check("in_reply_to is kept", r3.messages[1]?.in_reply_to === online.msg_id);

// 4. 返したものは次の wait で返さない。any は 1 通で返る。待ち時間を過ぎたら timed_out
await peerSend(peer, { content: "note", status: "progress" });
const r4 = await host.wait(3000, "any");
check("wait any returns on first message", r4.messages.length === 1 && r4.messages[0].content === "note" && !r4.final);
const t0 = Date.now();
const r5 = await host.wait(1000, "final");
check("wait times out with nothing new", r5.timed_out && r5.messages.length === 0 && Date.now() - t0 >= 1000 && Date.now() - t0 < 2000, `${Date.now() - t0}ms`);

// 5. キャンセルされた wait は既読にしない
await peerSend(peer, { content: "while aborted", status: "done" });
const ac = new AbortController();
ac.abort();
const r6 = await host.wait(1000, "final", ac.signal);
const r7 = await host.wait(1000, "final");
check("aborted wait does not consume messages", r6.messages.length === 0 && r7.messages[0]?.content === "while aborted");

// 5b. end で終わらせた wait は、それまでに届いたものを返して既読にする
await peerSend(peer, { content: "progress before end", status: "progress" });
const endAc = new AbortController();
setTimeout(() => endAc.abort(), 300);
const t1 = Date.now();
const r7b = await host.wait(5000, "final", undefined, endAc.signal);
const r7c = await host.wait(0, "any");
check("ended wait returns early with arrived messages", Date.now() - t1 < 2000 && !r7b.timed_out && r7b.messages.map((m) => m.content).join(",") === "progress before end", `${Date.now() - t1}ms`);
check("ended wait consumes messages", r7c.messages.length === 0);

// 6. history は新しい順で、既読かどうかも返す
const h = readHistory(paths, 3);
check("history is newest first with read flags", h.map((m) => m.content).join(",") === "progress before end,while aborted,note" && h.every((m) => m.read), JSON.stringify(h.map((m) => [m.content, m.read])));

// 7. 不正な status は拒否される
const bad = await peerSend(peer, { content: "x", status: "finished" });
check("peer send rejects unknown status", bad.isError === true);

// 8. ホストが止まっている間にピアが送ったものは、ホストを起動し直すと届く
host.stop();
await sleep(300);
const queued = await peerSend(peer, { content: "while host is down", status: "done" });
check("peer send while host is down is queued", String(queued.status).startsWith("queued"), JSON.stringify(queued));
host = newMailbox();
host.start();
const r8 = await host.wait(10_000, "final");
check("message sent while host was down arrives after restart", r8.messages.map((m) => m.content).includes("while host is down"));

// 9. ホストが再送しても、ピアは 2 回 push しない（ack は返す）
const outFile = join(paths.out, readdirSync(paths.out).sort()[0]);
const rec = JSON.parse(readFileSync(outFile, "utf8"));
writeFileSync(outFile, JSON.stringify({ ...rec, acked_at: null }) + "\n");
const before = peer.pushes.length;
host.stop();
await sleep(300);
host = newMailbox();
host.start();
check("redelivered message is acknowledged again", await until(() => host.counts().unacknowledged === 0));
check("redelivered message is not pushed twice", peer.pushes.length === before, `${before} -> ${peer.pushes.length}`);

// 10. ピアを起動し直しても、push 済みのものは push しない
await peer.client.close();
peer = await startPeer();
check("peer reconnects after restart", await until(() => host.connected));
await sleep(500);
check("no re-push after peer restart", peer.pushes.length === 0, String(peer.pushes.length));

await peer.client.close();
host.stop();
await sleep(200);
rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
