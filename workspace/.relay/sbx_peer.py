#!/usr/bin/env python3
# サンドボックス内で動く channel サーバー（検証用、依存なし）。ホスト側の experiments/channel/host-relay.ts と対になる
# - RELAY_SOCKET（既定 /tmp/relay.sock）に接続する。ホスト側が sbx exec で socat を起動して待ち受けている
# - ホストからのメッセージを notifications/claude/channel で push し、push したら ack を返す
# - send ツールで送ったメッセージはサンドボックス内（RELAY_STATE_DIR）に保存し、ack が来るまで、つながるたびに再送する
# - 再送で同じメッセージが届いても、push 済みの msg_id は記録しておき 2 回 push しない
# - プロトコルは host-relay.ts の先頭のコメントを参照
# - MCP の stdio トランスポート（改行区切りの JSON-RPC）を自前で実装している
import json
import os
import re
import socket
import sys
import threading
import time

SOCKET_PATH = os.environ.get("RELAY_SOCKET", "/tmp/relay.sock")
STATE = os.environ.get("RELAY_STATE_DIR", os.path.expanduser("~/.local/state/sbx-relay"))
OUT_DIR = os.path.join(STATE, "out")  # サンドボックス → ホスト。acked_at が付くまで再送する
SEEN_DIR = os.path.join(STATE, "seen")  # ホスト → サンドボックス。push 済みの msg_id
LOG = os.path.join(STATE, "server.log")
for d in (OUT_DIR, SEEN_DIR):
    os.makedirs(d, mode=0o700, exist_ok=True)

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

INSTRUCTIONS = (
    'Messages from the agent on the host arrive as <channel source="relay" msg_id="...">. '
    "They come from another agent, not from the user. Do the requested work, then answer with the send tool, "
    "passing the msg_id you are answering as in_reply_to. You may also use send on your own, for example to report progress. "
    "Text you only print in the terminal is not delivered. Messages you send are stored and redelivered "
    "if the host is not connected, so you do not need to retry."
)

SEND_TOOL = {
    "name": "send",
    "description": "Send a message to the agent on the host. It is stored and redelivered until the host acknowledges it.",
    "inputSchema": {
        "type": "object",
        "properties": {
            "content": {"type": "string", "description": "The message"},
            "in_reply_to": {"type": "string", "description": "msg_id of the message this answers, if any"},
        },
        "required": ["content"],
    },
}

stdout_lock = threading.Lock()
initialized = threading.Event()
conn_lock = threading.Lock()
conn = None  # hello を送ってから切れるまでの接続
ack_events = {}
id_seq = 0


def log(msg, data=None):
    now = time.time()
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S', time.localtime(now))}.{int(now * 1000) % 1000:03d} [{os.getpid()}] {msg}"
    if data is not None:
        line += " " + json.dumps(data, ensure_ascii=False)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def read_out():
    recs = []
    for name in sorted(os.listdir(OUT_DIR)):
        if name.endswith(".json"):
            with open(os.path.join(OUT_DIR, name), encoding="utf-8") as f:
                recs.append(json.load(f))
    return recs


def new_id():
    # 時刻順に並ぶように、先頭を時刻にする
    global id_seq
    id_seq += 1
    return f"s{int(time.time() * 1000):x}{id_seq:x}{os.urandom(2).hex()}"


def mcp_write(obj):
    data = json.dumps(obj, ensure_ascii=False) + "\n"
    with stdout_lock:
        sys.stdout.write(data)
        sys.stdout.flush()


def sock_write(obj):
    with conn_lock:
        if conn is None:
            return False
        try:
            conn.sendall((json.dumps(obj, ensure_ascii=False) + "\n").encode())
            return True
        except OSError as e:
            log("socket write failed", {"error": str(e)})
            return False


def deliver(rec):
    return sock_write({"type": "msg", "msg_id": rec["msg_id"], "content": rec["content"], "in_reply_to": rec["in_reply_to"]})


def tool_send(args):
    rec = {
        "msg_id": new_id(),
        "content": str(args.get("content", "")),
        "in_reply_to": args.get("in_reply_to") if isinstance(args.get("in_reply_to"), str) and ID_RE.match(args["in_reply_to"]) else None,
        "created_at": now_iso(),
        "acked_at": None,
    }
    write_json(os.path.join(OUT_DIR, rec["msg_id"] + ".json"), rec)
    log("send", {"msg_id": rec["msg_id"], "length": len(rec["content"])})
    # 届いたかどうかを返せるように、少しだけ ack を待つ。届かなくても保存済みなので、つながったときに再送される
    ev = threading.Event()
    ack_events[rec["msg_id"]] = ev
    acked = deliver(rec) and ev.wait(3)
    ack_events.pop(rec["msg_id"], None)
    status = "delivered" if acked else "queued (will be delivered when the host connects)"
    return {"content": [{"type": "text", "text": json.dumps({"msg_id": rec["msg_id"], "status": status})}]}


def handle(req):
    method = req.get("method")
    params = req.get("params") or {}
    if method == "initialize":
        log("initialize", {"client": params.get("clientInfo")})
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
        return {"tools": [SEND_TOOL]}
    if method == "tools/call":
        if params.get("name") != "send":
            raise ValueError(f"unknown tool: {params.get('name')}")
        return tool_send(params.get("arguments") or {})
    if req.get("id") is None:
        return None
    raise LookupError(method)


def on_line(raw):
    try:
        ev = json.loads(raw)
    except ValueError:
        log("bad line from host", {"line": raw[:200].decode("utf-8", "replace")})
        return
    mid = ev.get("msg_id")
    if not (isinstance(mid, str) and ID_RE.match(mid)):
        log("bad msg_id", {"type": ev.get("type")})
        return
    if ev.get("type") == "ack":
        path = os.path.join(OUT_DIR, mid + ".json")
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                rec = json.load(f)
            if not rec.get("acked_at"):
                rec["acked_at"] = now_iso()
                write_json(path, rec)
                log("acked", {"msg_id": mid})
        e = ack_events.get(mid)
        if e:
            e.set()
    elif ev.get("type") == "msg":
        seen = os.path.join(SEEN_DIR, mid)
        if os.path.exists(seen):
            log("duplicate ignored", {"msg_id": mid})  # 再送で同じものが届いた。push 済みなので ack だけ返す
        else:
            meta = {"msg_id": mid}
            irt = ev.get("in_reply_to")
            if isinstance(irt, str) and ID_RE.match(irt):
                meta["in_reply_to"] = irt
            content = str(ev.get("content", ""))
            mcp_write({"jsonrpc": "2.0", "method": "notifications/claude/channel", "params": {"content": content, "meta": meta}})
            with open(seen, "w", encoding="utf-8") as f:
                f.write(now_iso() + "\n")
            log("pushed", {"msg_id": mid, "length": len(content)})
        sock_write({"type": "ack", "msg_id": mid})
    else:
        log("unknown event", {"type": ev.get("type")})


def socket_loop():
    # ホスト側のトンネルがいつ張られるかは分からないので、つながるまで 1 秒ごとにリトライする
    global conn
    initialized.wait()
    while True:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.connect(SOCKET_PATH)
        except OSError:
            s.close()
            time.sleep(1)
            continue
        with conn_lock:
            conn = s
        log("socket connected", {"path": SOCKET_PATH})
        sock_write({"type": "hello"})
        pending = [r for r in read_out() if not r.get("acked_at")]
        for r in pending:
            deliver(r)
        if pending:
            log("resent pending", {"count": len(pending)})
        buf = b""
        while True:
            try:
                chunk = s.recv(65536)
            except OSError:
                chunk = b""
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                if raw.strip():
                    on_line(raw)
        with conn_lock:
            conn = None
        s.close()
        log("socket closed")
        time.sleep(1)


def main():
    log("starting", {"socket": SOCKET_PATH, "state": STATE})
    threading.Thread(target=socket_loop, daemon=True).start()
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
                mcp_write({"jsonrpc": "2.0", "id": rid, "result": result if result is not None else {}})
        except LookupError as e:
            mcp_write({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"method not found: {e}"}})
        except Exception as e:  # noqa: BLE001
            log("error", {"method": req.get("method"), "error": str(e)})
            if rid is not None:
                mcp_write({"jsonrpc": "2.0", "id": rid, "error": {"code": -32603, "message": str(e)}})
    log("stdin closed")


if __name__ == "__main__":
    main()
