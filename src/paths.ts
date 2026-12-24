// ホスト側の作業ファイル（メールボックス、所有者ロック、ピアの状態）の置き場所
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
// パスの一部に使うので、区切り文字や ".." を含む名前は受け付けない
export const SANDBOX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// ホストが止まっている間にピアが送ったメッセージを次の起動で受け取れるよう、
// 再起動で消える $XDG_RUNTIME_DIR ではなく $XDG_STATE_HOME に置く
export function stateDir(): string {
    const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
    const dir = join(base, "sbx-claude-channel");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
}

export interface PeerPaths {
    dir: string;
    out: string; // 送信して ack を待っているメッセージ
    in: string; // 受信したメッセージ
    cursor: string; // wait で返した最後の位置
    state: string; // ピアの session_id など（再開用）
    owner: string; // この名前を使っている MCP サーバーの PID
    log: string; // トンネルとメールボックスのログ
}

// 別々のリポジトリ（サンドボックス）で同じ名前を使っても衝突しないよう、サンドボックスごとに分ける
export function peerPaths(sandbox: string, name: string, base: string = stateDir()): PeerPaths {
    if (!SANDBOX_PATTERN.test(sandbox)) throw new Error(`invalid sandbox name: ${sandbox} (allowed: ${SANDBOX_PATTERN})`);
    if (!NAME_PATTERN.test(name)) throw new Error(`invalid peer name: ${name} (allowed: ${NAME_PATTERN})`);
    const dir = join(base, sandbox, name);
    const paths = {
        dir,
        out: join(dir, "out"),
        in: join(dir, "in"),
        cursor: join(dir, "cursor"),
        state: join(dir, "state.json"),
        owner: join(dir, "owner"),
        log: join(dir, "channel.log"),
    };
    for (const d of [paths.out, paths.in]) mkdirSync(d, { recursive: true, mode: 0o700 });
    return paths;
}

export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: any) {
        return e?.code === "EPERM";
    }
}

// ピア由来の文字列から制御文字（エスケープシーケンスなど）を取り除く。改行とタブは残す
export function sanitize(s: string): string {
    return s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// シェルに渡す文字列を 1 つの引数としてクォートする
export function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}
