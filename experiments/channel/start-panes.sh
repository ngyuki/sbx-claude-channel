#!/usr/bin/env bash
# 検証用：tmux の新しいウィンドウを上下に分割して、2 つの Claude Code を起動する
#   上：サンドボックス側（channel サーバー sbx_peer.py を読み込む）
#   下：ホスト側（MCP サーバー host-relay.ts を読み込む）。メインとして操作するのはこちら
#
# usage: start-panes.sh [--auto-approve] [ホスト側の claude に渡す追加の引数...]
#   例: start-panes.sh --auto-approve --continue
#
#   --auto-approve  サンドボックス側に出る開発用 channel の確認画面を、tmux からキー入力して自動で承認する
#                   公式に確認を省く方法は無いため、画面に確認が出たのを待って Enter を送る
#                   読み込むのが自作の channel サーバー（sbx_peer.py）だけであることを前提にした、検証用の回避策
#
# 環境変数
#   RELAY_SANDBOX   サンドボックス名（既定: sbx-claude-channel）。host-relay.ts にもそのまま渡る
#   RELAY_HOST_DIR  ホスト側の claude を起動するディレクトリ（既定: $XDG_STATE_HOME/sbx-claude-channel/host-agent）
#                   リポジトリとは別のディレクトリにして、--continue でほかのセッションを再開しないようにする
set -euo pipefail

auto_approve=0
if [[ ${1:-} == --auto-approve ]]; then
  auto_approve=1
  shift
fi

root=$(cd "$(dirname "$0")/../.." && pwd)
sandbox=${RELAY_SANDBOX:-sbx-claude-channel}
host_dir=${RELAY_HOST_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/sbx-claude-channel/host-agent}
mkdir -p "$host_dir"

hold='echo; read -r -p "exited. press enter to close the pane"'
sbx_cmd="sbx exec -it -w '$root/workspace' '$sandbox' claude --mcp-config '$root/workspace/.relay/mcp-peer.json' --strict-mcp-config --dangerously-load-development-channels server:relay; $hold"
host_cmd="RELAY_ROOT='$root' claude --mcp-config '$root/experiments/channel/host-mcp.json' --strict-mcp-config --allowedTools 'mcp__sbx-relay__send mcp__sbx-relay__wait mcp__sbx-relay__status' $*; $hold"

top=$(tmux new-window -d -n relay-test -P -F '#{pane_id}' "$sbx_cmd")
bottom=$(tmux split-window -d -v -t "$top" -c "$host_dir" -P -F '#{pane_id}' "$host_cmd")
tmux select-pane -t "$bottom"
echo "sandbox(top)=$top host(bottom)=$bottom"

if (( auto_approve )); then
  # 確認画面で「1. I am using this for local development」が選ばれている状態になるのを待って Enter を送る
  # sbx exec の起動待ちがあるので、最大 60 秒待つ
  for _ in $(seq 1 120); do
    if tmux capture-pane -p -t "$top" | grep -q '❯ 1\. I am using this for local development'; then
      tmux send-keys -t "$top" Enter
      echo "development channel prompt approved"
      exit 0
    fi
    sleep 0.5
  done
  echo "development channel prompt did not appear within 60s" >&2
  exit 1
fi
