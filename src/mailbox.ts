// ホスト側のメールボックスと、トンネル上のプロトコル
//
// トンネル（sbx exec -i の先の socat）の stdin/stdout に、JSON Lines で次のメッセージを流す。両方向で同じ形
//   {"type":"hello","version":1}                         つながったときに送る。バージョンが合わなければ切る
//   {"type":"msg","msg_id":"...","content":"...","in_reply_to":"...","status":"done"}
//                                                         status はピアからのときだけ（progress / done / question）
//   {"type":"ack","msg_id":"..."}                        msg を受け取って保存（ホスト）または push（ピア）したら返す
//
// 送る側は ack が来るまで保存しておき、つながるたびに再送する。受け取る側は msg_id で重複を除く
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type PeerPaths } from "./paths.ts";

export const PROTOCOL_VERSION = 1;
export const MAX_CONTENT_LENGTH = 100_000;
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type PeerStatus = "progress" | "done" | "question";
const PEER_STATUSES: readonly string[] = ["progress", "done", "question"];
const FINAL_STATUSES: readonly string[] = ["done", "question"];

interface OutRecord {
    msg_id: string;
    content: string;
    in_reply_to: string | null;
    created_at: string;
    acked_at: string | null;
}

export interface InRecord {
    msg_id: string;
    status: PeerStatus;
    in_reply_to: string | null;
    received_at: string;
    // ピアが送った本文。信頼できないデータとして扱う
    content: string;
}

export interface SendResult {
    msg_id: string;
    delivered: boolean;
}

export interface WaitResult {
    messages: InRecord[];
    // done か question が含まれているか
    final: boolean;
    timed_out: boolean;
    waited_ms: number;
}

export interface MailboxOptions {
    paths: PeerPaths;
    // トンネルのプロセスを起動する。終了したら張り直す
    spawnTunnel: () => ChildProcessWithoutNullStreams;
    // send で ack を待つ時間
    ackWaitMs?: number;
    // トンネルが終了してから張り直すまでの時間
    respawnDelayMs?: number;
}

const validId = (v: unknown): v is string => typeof v === "string" && ID_PATTERN.test(v);

function writeJson(path: string, obj: unknown): void {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
}

function readJsonFiles<T>(dir: string): { file: string; rec: T }[] {
    return readdirSync(dir)
        .filter((n) => n.endsWith(".json"))
        .sort()
        .map((file) => ({ file, rec: JSON.parse(readFileSync(join(dir, file), "utf8")) as T }));
}

function readCursor(paths: PeerPaths): string {
    try {
        return readFileSync(paths.cursor, "utf8").trim();
    } catch {
        return "";
    }
}

// 受信したメッセージを新しい順に返す。既読かどうか（wait で返したか）は変えない
export function readHistory(paths: PeerPaths, limit: number): (InRecord & { read: boolean })[] {
    const cursor = readCursor(paths);
    return readJsonFiles<InRecord>(paths.in)
        .slice(-limit)
        .reverse()
        .map(({ file, rec }) => ({ ...rec, read: file <= cursor }));
}

let idSeq = 0;
// ファイル名を並べたときに時刻順になるよう、先頭を時刻にする
export function newMessageId(prefix: string): string {
    idSeq = (idSeq + 1) % 1296;
    return `${prefix}${Date.now().toString(36).padStart(9, "0")}${idSeq.toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 6)}`;
}

export class Mailbox {
    readonly paths: PeerPaths;
    connected = false;
    // ピアとつながらなかった理由など（status で見せる）
    lastError: string | undefined;

    private opts: MailboxOptions;
    private child: ChildProcessWithoutNullStreams | undefined;
    private stopped = true;
    private respawnTimer: NodeJS.Timeout | undefined;
    private ackWaiters = new Map<string, () => void>();
    private inboxWaiters = new Set<() => void>();
    private connectWaiters = new Set<() => void>();
    private receivedIds = new Set<string>();
    private inSeq = 0;

    constructor(opts: MailboxOptions) {
        this.opts = opts;
        this.paths = opts.paths;
        for (const { file } of readJsonFiles<InRecord>(this.paths.in)) {
            const m = file.match(/^\d+-(.+)\.json$/);
            if (m) this.receivedIds.add(m[1]);
        }
    }

    log(msg: string, data?: unknown): void {
        try {
            appendFileSync(this.paths.log, `${new Date().toISOString()} [${process.pid}] ${msg}${data === undefined ? "" : " " + JSON.stringify(data)}\n`, { mode: 0o600 });
        } catch {
            // ログが書けなくても動作は続ける
        }
    }

    // ---- トンネル ----

    start(): void {
        if (!this.stopped) return;
        this.stopped = false;
        this.spawn();
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.respawnTimer);
        const c = this.child;
        this.child = undefined;
        this.connected = false;
        if (c) {
            c.stdin.end();
            c.kill("SIGTERM");
        }
        for (const w of [...this.inboxWaiters, ...this.connectWaiters]) w();
    }

    private spawn(): void {
        let c: ChildProcessWithoutNullStreams;
        try {
            c = this.opts.spawnTunnel();
        } catch (e: any) {
            this.lastError = `failed to start the tunnel: ${e?.message ?? e}`;
            this.log("tunnel spawn failed", this.lastError);
            this.scheduleRespawn();
            return;
        }
        this.child = c;
        this.log("tunnel started", { pid: c.pid });
        createInterface({ input: c.stdout }).on("line", (line) => this.onLine(c, line));
        c.stderr.on("data", (d) => {
            const s = String(d).trim();
            if (s) this.log("tunnel stderr", s.slice(0, 500));
        });
        c.on("error", (e) => this.log("tunnel error", String(e)));
        c.on("exit", (code, signal) => {
            this.log("tunnel exited", { code, signal });
            if (this.child === c) {
                this.child = undefined;
                this.connected = false;
            }
            // socat は 1 接続で終わるので、ピアがつなぎ直せるように張り直す
            this.scheduleRespawn();
        });
    }

    private scheduleRespawn(): void {
        if (this.stopped) return;
        clearTimeout(this.respawnTimer);
        this.respawnTimer = setTimeout(() => {
            if (!this.stopped && !this.child) this.spawn();
        }, this.opts.respawnDelayMs ?? 1000);
    }

    private write(obj: unknown): boolean {
        if (!this.child || !this.connected) return false;
        this.child.stdin.write(JSON.stringify(obj) + "\n");
        return true;
    }

    private onLine(c: ChildProcessWithoutNullStreams, line: string): void {
        if (this.child !== c) return;
        let ev: Record<string, unknown>;
        try {
            ev = JSON.parse(line);
        } catch {
            this.log("bad line from peer", line.slice(0, 200));
            return;
        }
        if (ev.type === "hello") {
            if (ev.version !== PROTOCOL_VERSION) {
                this.lastError = `protocol version mismatch: peer ${String(ev.version)}, host ${PROTOCOL_VERSION}`;
                this.log(this.lastError);
                c.stdin.end();
                return;
            }
            this.connected = true;
            this.lastError = undefined;
            this.write({ type: "hello", version: PROTOCOL_VERSION });
            this.log("peer connected");
            this.resendPending();
            for (const w of this.connectWaiters) w();
        } else if (ev.type === "ack" && validId(ev.msg_id)) {
            this.onAck(ev.msg_id);
        } else if (ev.type === "msg" && validId(ev.msg_id)) {
            this.onMessage(ev);
        } else {
            this.log("unknown event", line.slice(0, 200));
        }
    }

    private onAck(msgId: string): void {
        const path = join(this.paths.out, `${msgId}.json`);
        if (existsSync(path)) {
            const rec = JSON.parse(readFileSync(path, "utf8")) as OutRecord;
            if (!rec.acked_at) {
                rec.acked_at = new Date().toISOString();
                writeJson(path, rec);
                this.log("acked", { msg_id: msgId });
            }
        }
        this.ackWaiters.get(msgId)?.();
    }

    // ピアから来た内容は信頼できないデータとして扱い、保存して wait で渡すだけにする
    private onMessage(ev: Record<string, unknown>): void {
        const msgId = ev.msg_id as string;
        if (this.receivedIds.has(msgId)) {
            // 再送で同じものが届いた。保存済みなので ack だけ返す
            this.log("duplicate ignored", { msg_id: msgId });
        } else {
            const content = String(ev.content ?? "").slice(0, MAX_CONTENT_LENGTH);
            const rec: InRecord = {
                msg_id: msgId,
                status: PEER_STATUSES.includes(ev.status as string) ? (ev.status as PeerStatus) : "done",
                in_reply_to: validId(ev.in_reply_to) ? ev.in_reply_to : null,
                received_at: new Date().toISOString(),
                content,
            };
            // ファイル名の先頭を受信時刻と連番にして、受信順に並ぶようにする
            this.inSeq = (this.inSeq + 1) % 1000;
            const file = `${Date.now().toString().padStart(15, "0")}${this.inSeq.toString().padStart(3, "0")}-${msgId}.json`;
            writeJson(join(this.paths.in, file), rec);
            this.receivedIds.add(msgId);
            this.log("received", { msg_id: msgId, status: rec.status, in_reply_to: rec.in_reply_to, length: content.length });
            for (const w of this.inboxWaiters) w();
        }
        this.write({ type: "ack", msg_id: msgId });
    }

    private resendPending(): void {
        const pending = readJsonFiles<OutRecord>(this.paths.out).filter(({ rec }) => !rec.acked_at);
        for (const { rec } of pending) this.deliver(rec);
        if (pending.length) this.log("resent pending", { count: pending.length });
    }

    private deliver(rec: OutRecord): boolean {
        return this.write({ type: "msg", msg_id: rec.msg_id, content: rec.content, in_reply_to: rec.in_reply_to });
    }

    // つながるまで最大 timeoutMs 待つ
    waitConnected(timeoutMs: number): Promise<boolean> {
        if (this.connected) return Promise.resolve(true);
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.connectWaiters.delete(done);
                resolve(this.connected);
            };
            const timer = setTimeout(done, timeoutMs);
            this.connectWaiters.add(done);
        });
    }

    // ---- メッセージ ----

    // 保存してから送る。届かなくても、つながったときに再送される
    async send(content: string, inReplyTo?: string): Promise<SendResult> {
        if (content.length > MAX_CONTENT_LENGTH) throw new Error(`content is too long (${content.length} > ${MAX_CONTENT_LENGTH} characters)`);
        if (inReplyTo !== undefined && !validId(inReplyTo)) throw new Error(`invalid in_reply_to: ${inReplyTo}`);
        const rec: OutRecord = {
            msg_id: newMessageId("h"),
            content,
            in_reply_to: inReplyTo ?? null,
            created_at: new Date().toISOString(),
            acked_at: null,
        };
        writeJson(join(this.paths.out, `${rec.msg_id}.json`), rec);
        this.log("send", { msg_id: rec.msg_id, length: content.length });
        // 届いたかどうかを返せるように、少しだけ ack を待つ
        const delivered = this.deliver(rec) && await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
                this.ackWaiters.delete(rec.msg_id);
                resolve(false);
            }, this.opts.ackWaitMs ?? 3000);
            this.ackWaiters.set(rec.msg_id, () => {
                clearTimeout(timer);
                this.ackWaiters.delete(rec.msg_id);
                resolve(true);
            });
        });
        return { msg_id: rec.msg_id, delivered };
    }

    private readCursor(): string {
        return readCursor(this.paths);
    }

    private unread(): { file: string; rec: InRecord }[] {
        const cursor = this.readCursor();
        return readJsonFiles<InRecord>(this.paths.in).filter(({ file }) => file > cursor);
    }

    // 前に返したもの以降の新しいメッセージを待つ
    // until が "final" なら done か question が届くまで、"any" なら何か届くまで待つ。待ち時間を過ぎたら、それまでに届いたものを返す
    // signal はキャンセル（何も既読にせずに返る）、end は待つのを終わらせる（それまでに届いたものを返して既読にする）
    async wait(timeoutMs: number, until: "final" | "any", signal?: AbortSignal, end?: AbortSignal): Promise<WaitResult> {
        const t0 = Date.now();
        const ready = (list: { rec: InRecord }[]) =>
            until === "any" ? list.length > 0 : list.some(({ rec }) => FINAL_STATUSES.includes(rec.status));
        let list = this.unread();
        let timedOut = false;
        while (!ready(list) && !signal?.aborted && !end?.aborted && !this.stopped) {
            const remaining = timeoutMs - (Date.now() - t0);
            if (remaining <= 0) {
                timedOut = true;
                break;
            }
            await new Promise<void>((resolve) => {
                const done = () => {
                    clearTimeout(timer);
                    this.inboxWaiters.delete(done);
                    signal?.removeEventListener("abort", done);
                    end?.removeEventListener("abort", done);
                    resolve();
                };
                const timer = setTimeout(done, remaining);
                this.inboxWaiters.add(done);
                signal?.addEventListener("abort", done);
                end?.addEventListener("abort", done);
            });
            list = this.unread();
        }
        // キャンセルされたときは既読にしない（次の wait で同じものを返す）
        if (signal?.aborted) list = [];
        if (list.length) writeFileSync(this.paths.cursor, list[list.length - 1].file + "\n", { mode: 0o600 });
        const messages = list.map(({ rec }) => rec);
        this.log("wait returned", { count: messages.length, waited_ms: Date.now() - t0, aborted: Boolean(signal?.aborted), ended: Boolean(end?.aborted) });
        return { messages, final: messages.some((m) => FINAL_STATUSES.includes(m.status)), timed_out: timedOut, waited_ms: Date.now() - t0 };
    }

    counts(): { unacknowledged: number; unread: number } {
        return {
            unacknowledged: readJsonFiles<OutRecord>(this.paths.out).filter(({ rec }) => !rec.acked_at).length,
            unread: this.unread().length,
        };
    }
}
