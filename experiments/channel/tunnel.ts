// sbx exec の stdio をトンネルにして、ホストとサンドボックス内の channel サーバーをつなぐ（検証用）
//
// usage:
//   node tunnel.ts serve [sandbox]            トンネルを張り、ホスト側の Unix ソケットで待ち受ける
//   node tunnel.ts send MESSAGE [timeoutSec]  メッセージを送り、最初の返信を待って表示する
//
// serve はサンドボックス内で `socat STDIO UNIX-LISTEN:/tmp/relay.sock` を起動し、その stdin/stdout を
// ホスト側ソケット（$XDG_RUNTIME_DIR/sbx-claude-channel/relay.sock, 0600）の接続とつなぐ。
// - ホストのクライアントが書いた行 → サンドボックスへ
// - サンドボックスから来た行 → 接続中のすべてのクライアントへ（ログにも残す）
// socat は 1 接続で終了するので、channel サーバーがつなぎ直せるように終了したら起動し直す。
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const runtimeDir = join(process.env.XDG_RUNTIME_DIR ?? "/tmp", "sbx-claude-channel");
const hostSocket = join(runtimeDir, "relay.sock");
const logFile = join(runtimeDir, "tunnel.log");
const sandboxSocket = "/tmp/relay.sock";

const log = (msg: string, data?: unknown) =>
    appendFileSync(logFile, `${new Date().toISOString()} ${msg}${data === undefined ? "" : " " + JSON.stringify(data)}\n`);

// 接続待ちの socat は stdin を読まないので、sbx exec のクライアントを止めても EOF に気づかずサンドボックス内に残る。
// 起動時と停止時に、サンドボックス内で明示的に止める
function killLeftover(sandbox: string) {
    const r = spawnSync("sbx", ["exec", "--no-progress", sandbox, "pkill", "-f", `^socat STDIO UNIX-LISTEN:${sandboxSocket}`]);
    log("kill leftover socat", { status: r.status });
}

function serve(sandbox: string) {
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    killLeftover(sandbox);
    const clients = new Set<Socket>();
    let child: ChildProcessWithoutNullStreams | null = null;
    let stopping = false;

    const startChild = () => {
        const c = spawn("sbx", [
            "exec", "-i", "--no-progress", sandbox,
            "socat", "STDIO", `UNIX-LISTEN:${sandboxSocket},unlink-early,mode=600`,
        ]);
        child = c;
        log("tunnel started", { pid: c.pid });
        createInterface({ input: c.stdout }).on("line", (line) => {
            log("sbx->host", line.slice(0, 500));
            for (const s of clients) s.write(line + "\n");
        });
        c.stderr.on("data", (d) => log("sbx stderr", String(d).trim()));
        c.on("exit", (code, signal) => {
            log("tunnel exited", { code, signal });
            child = null;
            if (!stopping) setTimeout(startChild, 1000);
        });
    };

    rmSync(hostSocket, { force: true });
    const server = createServer((sock) => {
        clients.add(sock);
        createInterface({ input: sock }).on("line", (line) => {
            log("host->sbx", line.slice(0, 500));
            child?.stdin.write(line + "\n");
        });
        sock.on("close", () => clients.delete(sock));
        sock.on("error", () => clients.delete(sock));
    });
    server.listen(hostSocket, () => {
        chmodSync(hostSocket, 0o600);
        log("listening", { hostSocket, sandbox });
        console.log(`listening on ${hostSocket} (sandbox=${sandbox})`);
    });
    startChild();

    const stop = () => {
        stopping = true;
        child?.stdin.end();
        child?.kill("SIGTERM");
        server.close();
        rmSync(hostSocket, { force: true });
        killLeftover(sandbox);
        log("stopped");
        setTimeout(() => process.exit(0), 500);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
}

function send(message: string, timeoutSec: number) {
    const t0 = Date.now();
    // 返信は接続中の全クライアントに配られるので、自分で付けた msg_id 宛ての返信だけを待つ
    const msgId = `h${t0.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const sock = createConnection(hostSocket, () => {
        sock.write(JSON.stringify({ msg_id: msgId, content: message }) + "\n");
    });
    const timer = setTimeout(() => {
        console.error(`timeout after ${timeoutSec}s`);
        process.exit(1);
    }, timeoutSec * 1000);
    createInterface({ input: sock }).on("line", (line) => {
        let ev: { type?: string; msg_id?: string };
        try {
            ev = JSON.parse(line);
        } catch {
            return;
        }
        if (ev.type !== "reply" || ev.msg_id !== msgId) return;
        clearTimeout(timer);
        console.log(`elapsed_ms=${Date.now() - t0}`);
        console.log(line);
        sock.end();
    });
    sock.on("error", (e) => {
        console.error(`cannot connect to ${hostSocket}: ${e.message}`);
        process.exit(1);
    });
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "serve") serve(rest[0] ?? "sbx-claude-channel");
else if (cmd === "send" && rest[0] !== undefined) send(rest[0], Number(rest[1] ?? "60"));
else {
    console.error("usage: node tunnel.ts serve [sandbox] | send MESSAGE [timeoutSec]");
    process.exit(2);
}
