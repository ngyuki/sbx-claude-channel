# 検証結果

sbx 内の Claude Code へ channels で push 通知する仕組みについての、調査と実測の結果。検証の計画は [plan.md](plan.md)、背景と要件は [requirements.md](requirements.md) を参照。

- 数値と挙動は、検証日と「環境」の節に書いたバージョンでのもの
- 新しく実測したことは、章を追加して記録する

検証日：2026-12-19

## 環境

| 項目               | 値                   |
|--------------------|----------------------|
| ホスト Claude Code | 2.1.352              |
| sbx 内 Claude Code | 2.1.353              |
| sbx                | v0.56.0              |
| Node               | v26.14.0             |
| Python（sbx 内）   | 3.14.11              |
| サンドボックス     | `sbx-claude-channel` |

- ホスト側のスクリプトは Node の型ストリップで `.ts` を直接実行する
- sbx 内には node が無いため、sbx 内で動かすものは Python（標準ライブラリのみ）で書いた

サンドボックスの構成：

- プロジェクトの `sbxenv.yaml` から作成する。PATH を明示すると `~/.sbxenv.yaml` は読まれない

```bash
sbx env create .
```

- `sbxenv.yaml` で `workspace: ${{ env.projectDir }}/workspace` を指定し、ホストで動かすコード（`experiments/`）をサンドボックスから書き換えられないようにした
- ホストのユーザー設定（CLAUDE.md、スキルなど）はマウントしていない
- sbx 内の claude は `permissionMode=bypassPermissions` で動作する（sbx の既定）

## 1. 既存機能の調査

公式ドキュメント（code.claude.com/docs）と CLI のヘルプによる調査結果。「実測」と書いたもの以外はドキュメント上の記載。

- Cross-session messaging：不可
    - 同一マシンはセッションごとの Unix ドメインソケット（`CLAUDE_CODE_MESSAGING_SOCKET`）で直接通信し、別マシンは Remote Control 経由で通信する
    - 「コンテナ内のセッションとホストのセッションは互いに届かない」とドキュメントに明記されている
- Agent Teams：不可
    - 通信は `~/.claude/teams/{team}/inboxes/` のメールボックス JSON ファイルで行う。teammate はホスト上で起動され、起動方法の差し替えは文書化されていない
- Remote Control：未検証
    - claude.ai 経由で中継される。sbx 内でのサインインと中継への到達が必要になり、認証情報をサンドボックスに置くことになるため試していない
- Channels：可能（実測、3〜7 章）

Channels について、ドキュメントで分かっていること：

- channel は、実行中のセッションへイベントを push する MCP サーバー
    - initialize の応答で `capabilities.experimental['claude/channel']` を宣言する
    - `notifications/claude/channel`（`content` と `meta`）を送ると、セッションに `<channel source="..." ...>` として届く
- 返信させたい場合は、channel サーバーが reply 用のツールを提供する
    - permission relay（`claude/channel/permission`）を宣言すると、ツール実行の許可や拒否を外から返せる（今回は未検証）
- channel サーバーは、Claude Code が stdio で起動するサブプロセスとして動く
- 読み込み方
    - 許可リストにあるプラグインは `--channels plugin:...` で読み込む
    - 自作の channel は `--dangerously-load-development-channels server:<name>` で読み込む
- 開発用フラグには、次の制約がある
    - `-p` や Agent SDK から起動すると無視される
    - 起動時に確認プロンプトが出るため、対話モードでしか使えない
- 認証と組織のポリシー
    - claude.ai か Console の認証が必要
    - claude.ai の Team / Enterprise では、組織の管理者が channels を有効にしておく必要がある
- Claude Code は通知を受け取っても確認応答を返さない。読み込まれていないサーバーからのイベントは、何も言わずに捨てられる
- research preview であり、フラグの書き方とプロトコルは変わる可能性がある

## 2. `sbx exec` の I/O 検証（実測）

ホストとサンドボックスの間の通り道として、`sbx exec` の標準入出力を調べた（6 章のトンネルの土台）。

スクリプト：`experiments/exec-echo.ts`、`experiments/exec-kill.sh`

- 標準入力はサンドボックス内のプロセスに転送される。`-i` が必要で、`-t` 無し（非 TTY）で問題ない
- stdout と stderr は分離して取得できる。`--no-progress` を付ければ stdout に進捗表示は混入しない
- stdin を開いたまま 1 行ずつ往復できる。往復の遅延は 1〜14ms で、行単位のバッファリングによる遅延は見られなかった
- 10 秒アイドル後も往復できた
- stdin を閉じると EOF がサンドボックス内に届き、プロセスは正常終了する
- `sbx exec` 1 回の起動コストは 260〜680ms（`sbx exec true` で計測）

`sbx exec` クライアントを止めたときのサンドボックス内プロセス：

- stdin を読まないプロセス（`sleep`）
    - クライアントに SIGTERM / SIGKILL を送っても、34 秒以上残った（PPID 0）
    - stdin を閉じても残る（読まないので当然）
- stdin を読むプロセス（`cat`）
    - クライアントに SIGKILL を送ると、EOF を受けて終了した
- シグナルはサンドボックス内に伝わらない。伝わるのは stdin の EOF だけ
- 最初の試行で残った `sleep` は、後で確認したときには消えていた。sbx 側で何らかの回収が行われた可能性があるが、条件は特定できていない

## 3. channel サーバーと起動方法

channel サーバーは最小限の機能だけを持たせた。

- initialize で `experimental['claude/channel']` と `tools` を宣言する
- `instructions` で、メッセージが別のエージェントから届くこと、返信は reply ツールで送ることを伝える
- ホストから届いたメッセージを `notifications/claude/channel` で push する。`meta.msg_id` でメッセージを識別する
- `reply(msg_id, text)` ツールで受け取った返信を、ホストへ返す

sbx 内の claude は、tmux の別ペインで対話モードで起動する。

```bash
sbx exec -it sbx-claude-channel claude \
  --mcp-config <channel サーバーの MCP 設定> \
  --strict-mcp-config \
  --dangerously-load-development-channels server:relay
```

- 起動時に開発用 channel の警告が出るので、人がペインで承認する
- `--strict-mcp-config` で、sbx の MCP ゲートウェイや claude.ai のコネクタを読み込まないようにした
- 起動時に「server:relay · no MCP server configured with that name」という表示が出たが、動作には影響しなかった
- 組織のポリシーで channels がブロックされることはなかった

channel サーバーとホストの間の受け渡しを、次の 3 つの経路で試した。

| 経路                | 結果 | 送信から push まで       | 主な注意点                        |
|---------------------|------|--------------------------|-----------------------------------|
| A：MCP ゲートウェイ | 不可 | －                       | capability と通知が中継されない   |
| B：ファイル         | 可   | 0.5 秒以内（ポーリング） | virtiofs で readdir が遅れる      |
| C：stdio トンネル   | 可   | 数十ミリ秒以内           | 接続待ちの socat が残る           |

## 4. 経路 A：sbx の MCP ゲートウェイ経由（不可）

ホストの Node で動く channel サーバー（`experiments/channel/host-channel.ts`）を、`sbxenv.yaml` の `mcp.servers` に登録した。

```
claude ──HTTP──▶ mcp-gateway ──stdio──▶ host-channel.ts（ホスト）
```

- サンドボックス内の claude からは、`mcp-gateway`（`http://mcp-gateway.docker.internal/mcp`）という 1 つの HTTP MCP サーバーとして見える。登録したサーバーは、その後ろにぶら下がる
- ゲートウェイは下流のサーバーに対してはクライアント（`docker-sbx 0.1.0`）として振る舞い、複数のサーバーのツールをまとめて見せる
- ゲートウェイの initialize 応答の capabilities は `logging` / `prompts` / `resources` / `tools` だけで、`experimental['claude/channel']` が含まれていなかった。下流サーバーの `instructions` は `### relay` という見出し付きで中継されていた
- ゲートウェイの SSE ストリームを開いた状態で、下流サーバーに `notifications/claude/channel` を送らせた。下流サーバーのログには送信が記録されたが、SSE ストリームには何も流れてこなかった
- 指定できるサーバー名も `server:mcp-gateway` だけで、`server:relay` とは書けない

以上から、ゲートウェイ経由では channel として使えない。下流サーバーのプロセスはゲートウェイが 1 つだけ起動して複数のクライアントで共有するため、通知の届け先を決められないという構造上の理由もある。

## 5. 経路 B：ワークスペースのファイルをメールボックスにする（可）

channel サーバー（`workspace/.relay/sbx_channel.py`）を sbx 内で動かし、ワークスペースのファイルで受け渡した。MCP 設定は `workspace/.relay/mcp.json`。

```
host ──追記──▶ workspace/.relay/inbox.jsonl ──▶ sbx_channel.py ──push──▶ sbx の claude
host ◀──読む── workspace/.relay/outbox/*.json ◀── reply ツール ◀──────────┘
```

- ホストからの送信には `experiments/channel/relay-send.sh` を使う。`inbox.jsonl` に 1 行追記し、outbox に返信が出るまで待つ

結果：

- 待機中のセッションに `← relay: ...` としてメッセージが届き、claude が自分からターンを始めた。返信は reply ツールで outbox に届いた
- 送ってから返信が届くまでは 2〜5 秒だった
- 次のメッセージで「さっきの合言葉」を答えられ、会話のコンテキストは保たれた
- 処理中（`sleep 20` を実行中）に 2 通送ると、ターンが終わるのを待たずに、同じターンの途中で割り込む形で届いた。claude はそれも含めて 1 ターンで処理し、返信を 2 回送った
- `/exit` のあと、サンドボックス内に claude と channel サーバーのプロセスは残らなかった

つまずいた点：

- ワークスペースは virtiofs でマウントされている。ホストで作ったファイルは、サンドボックス内のディレクトリ一覧（readdir）にすぐには現れなかった（約 60 秒遅れた）
- 名前を指定して開けば最新の内容が読めるので、inbox は決まった名前のファイルへの追記方式にした

## 6. 経路 C：`sbx exec` の stdio トンネル（可、推奨）

ファイルの代わりに、`sbx exec -i` の stdin/stdout をトンネルにした。ポートの公開もネットワークポリシーの変更も不要で、接続は常にホストから始まる。

```
host クライアント ──▶ ホストの Unix ソケット（$XDG_RUNTIME_DIR/sbx-claude-channel/relay.sock, 0600）
                       │ experiments/channel/tunnel.ts serve
                       ▼
                 sbx exec -i <sandbox> socat STDIO UNIX-LISTEN:/tmp/relay.sock
                       ▲
                 sbx_channel.py（RELAY_SOCKET=/tmp/relay.sock） ──push──▶ sbx の claude
```

- channel サーバーは `workspace/.relay/mcp-sock.json` で起動する。環境変数 `RELAY_SOCKET` を指定するとソケット方式になり、つながるまで 1 秒ごとにリトライする
- 送受信は JSON Lines。ホストからは `{"msg_id", "content"}`、サンドボックスからは `{"type": "reply", "msg_id", "text"}` を送る
- ホストからの送信には `node experiments/channel/tunnel.ts send MESSAGE` を使う

結果：

- トンネル単体の往復は約 2 ミリ秒だった。ホストが送ってから push されるまで、また reply からホストに届くまでも数十ミリ秒以内だった（ホストとサンドボックスで時計が少しずれているので、厳密には測れない）
- 返信までの時間（2.5〜5 秒）は、ほぼモデルの処理時間だった
- 待機中の起動、コンテキストの維持、処理中に届いたメッセージの扱いは、経路 B と同じだった
- claude を再起動すると channel サーバーが切断し、socat が終了する。トンネルは 1 秒後に socat を起動し直し、新しい channel サーバーが自動でつなぎ直した

つまずいた点：

- 返信は接続中の全クライアントに配られる。最初は、処理中に送ったメッセージの送信側が、別のメッセージ宛ての返信を受け取ってしまった
    - ホスト側で `msg_id` を付けて送り、channel サーバーはそれをそのまま claude に渡すようにした。claude は reply にその `msg_id` を付けて返すので、送信側は自分宛ての返信だけを待てる
- 接続待ちの socat は stdin を読まないため、`sbx exec` のクライアントを止めても EOF に気づかず、サンドボックス内に残った（2 章と同じ現象）
    - `tunnel.ts` は起動時と停止時に、サンドボックス内の socat を `pkill` で止めるようにした
