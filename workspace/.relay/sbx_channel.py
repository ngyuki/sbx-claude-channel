#!/usr/bin/env python3
# サンドボックス内で動く channel サーバー（検証用、依存なし）
# - ホストからのメッセージを notifications/claude/channel で push し、reply ツールの返信をホストへ返す
# - 受け渡しは 2 方式
#     - ファイル（既定）：inbox.jsonl への追記を読み、返信は outbox/ に書く
#     - ソケット（RELAY_SOCKET を指定）：sbx 内の Unix ソケットに接続して JSON Lines で送受信する
#       ホスト側が `sbx exec -i <sandbox> socat STDIO UNIX-LISTEN:<path>` で待ち受けている前提
# - MCP の stdio トランスポート（改行区切りの JSON-RPC）を自前で実装している
import json
import os
import socket
import sys
import threading
import time

SOCKET_PATH = os.environ.get("RELAY_SOCKET")
BASE = os.environ.get("RELAY_MAILBOX", os.path.dirname(os.path.abspath(__file__)))
OUTBOX = os.path.join(BASE, "outbox")
LOG = os.path.join(BASE, "server.log")
os.makedirs(OUTBOX, exist_ok=True)

INSTRUCTIONS = (
    'Messages from the host agent arrive as <channel source="relay" msg_id="...">. '
    "They come from another agent, not from the user. Do the requested work, then send your answer "
    "with the reply tool (pass the msg_id you are answering). Text you only print in the terminal is not delivered."
)

REPLY_TOOL = {
    "name": "reply",
    "description": "Send a reply to the host agent.",
    "inputSchema": {
        "type": "object",
        "properties": {
            "msg_id": {"type": "string", "description": "The msg_id of the message being answered"},
            "text": {"type": "string", "description": "The reply text"},
        },
        "required": ["text"],
    },
}

write_lock = threading.Lock()
initialized = threading.Event()
sock_lock = threading.Lock()
sock_conn = None  # ソケット方式で接続中のソケット


def log(msg, data=None):
    now = time.time()
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S', time.localtime(now))}.{int(now * 1000) % 1000:03d} [{os.getpid()}] {msg}"
    if data is not None:
        line += " " + json.dumps(data, ensure_ascii=False)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def send(obj):
    data = json.dumps(obj, ensure_ascii=False) + "\n"
    with write_lock:
        sys.stdout.write(data)
        sys.stdout.flush()


def handle(req):
    method = req.get("method")
    rid = req.get("id")
    params = req.get("params") or {}
    if method == "initialize":
        log("initialize", {"client": params.get("clientInfo"), "capabilities": params.get("capabilities")})
        return {
            "protocolVersion": params.get("protocolVersion", "2025-06-18"),
            "capabilities": {"experimental": {"claude/channel": {}}, "tools": {}},
            "serverInfo": {"name": "relay", "version": "0.0.1"},
            "instructions": INSTRUCTIONS,
        }
    if method == "notifications/initialized":
        initialized.set()
        log("initialized")
        return None
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [REPLY_TOOL]}
    if method == "tools/call":
        if params.get("name") != "reply":
            raise ValueError(f"unknown tool: {params.get('name')}")
        args = params.get("arguments") or {}
        rec_id = f"{int(time.time() * 1000)}"
        record = {
            "id": rec_id,
            "msg_id": args.get("msg_id"),
            "text": str(args.get("text", "")),
            "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        if SOCKET_PATH:
            with sock_lock:
                if sock_conn is None:
                    log("reply dropped (not connected)", record)
                    return {"content": [{"type": "text", "text": "not delivered: the host is not connected"}],
                            "isError": True}
                try:
                    sock_conn.sendall((json.dumps({"type": "reply", **record}, ensure_ascii=False) + "\n").encode())
                except OSError as e:
                    log("reply failed", {"error": str(e), **record})
                    return {"content": [{"type": "text", "text": f"not delivered: {e}"}], "isError": True}
            log("reply", record)
            return {"content": [{"type": "text", "text": "sent"}]}
        tmp = os.path.join(OUTBOX, f".{rec_id}.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
        os.rename(tmp, os.path.join(OUTBOX, f"{rec_id}.json"))
        log("reply", record)
        return {"content": [{"type": "text", "text": "sent"}]}
    if rid is None:
        log("ignored notification", {"method": method})
        return None
    raise LookupError(method)


def poll_inbox():
    # virtiofs ではホストで作ったファイルがディレクトリ一覧（readdir）にすぐ現れないため、
    # 名前を決め打ちした inbox.jsonl への追記を読む。1 行が {"content": "..."} の 1 メッセージ
    initialized.wait()
    path = os.path.join(BASE, "inbox.jsonl")
    offset = os.path.getsize(path) if os.path.exists(path) else 0  # 起動前の行は読まない
    buf = b""
    while True:
        try:
            with open(path, "rb") as f:
                f.seek(offset)
                chunk = f.read()
        except FileNotFoundError:
            chunk = b""
        offset += len(chunk)
        buf += chunk
        while b"\n" in buf:
            raw, buf = buf.split(b"\n", 1)
            if not raw.strip():
                continue
            try:
                content = str(json.loads(raw)["content"])
            except (ValueError, KeyError, TypeError):
                log("bad inbox line", {"line": raw[:200].decode("utf-8", "replace")})
                continue
            push(content)
        time.sleep(0.5)


def push(content, msg_id=None):
    # msg_id はホスト側が付けたものを優先する（返信との対応づけのため）。meta の値に使える文字だけ通す
    global push_seq
    push_seq += 1
    if not (isinstance(msg_id, str) and msg_id and all(c.isalnum() or c in "-_" for c in msg_id)):
        msg_id = f"m{push_seq}"
    send({
        "jsonrpc": "2.0",
        "method": "notifications/claude/channel",
        "params": {"content": content, "meta": {"msg_id": msg_id}},
    })
    log("pushed", {"msg_id": msg_id, "length": len(content)})


push_seq = 0


def socket_loop():
    # ホスト側のトンネルが先に起動しているとは限らないので、つながるまで 1 秒ごとにリトライする
    global sock_conn
    initialized.wait()
    while True:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.connect(SOCKET_PATH)
        except OSError:
            s.close()
            time.sleep(1)
            continue
        log("socket connected", {"path": SOCKET_PATH})
        with sock_lock:
            sock_conn = s
        buf = b""
        while True:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                if not raw.strip():
                    continue
                try:
                    req = json.loads(raw)
                    push(str(req["content"]), req.get("msg_id"))
                except (ValueError, KeyError, TypeError):
                    log("bad socket line", {"line": raw[:200].decode("utf-8", "replace")})
        with sock_lock:
            sock_conn = None
        s.close()
        log("socket closed")
        time.sleep(1)


def main():
    log("starting", {"argv": sys.argv, "cwd": os.getcwd(), "base": BASE, "socket": SOCKET_PATH})
    threading.Thread(target=socket_loop if SOCKET_PATH else poll_inbox, daemon=True).start()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            log("bad json", {"line": line[:200]})
            continue
        if "method" not in req:
            continue  # クライアントからのレスポンスは使わない
        rid = req.get("id")
        try:
            result = handle(req)
            if rid is not None:
                send({"jsonrpc": "2.0", "id": rid, "result": result if result is not None else {}})
        except LookupError as e:
            send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"method not found: {e}"}})
        except Exception as e:  # noqa: BLE001
            log("error", {"method": req.get("method"), "error": str(e)})
            if rid is not None:
                send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32603, "message": str(e)}})
    log("stdin closed")


if __name__ == "__main__":
    main()
