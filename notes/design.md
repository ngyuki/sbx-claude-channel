# 設計

[verification.md](verification.md) の検証結果をもとに、`sbx-claude-channel` を本実装するための設計。文中の「〜章」は verification.md の章を指す。

実装の進め方とファイルの構成は、[sbx-claude-relay](https://github.com/ngyuki/sbx-claude-relay) に合わせる。sbx-claude-relay とは別のツールとし、このリポジトリで作る。

実装や変更の前に読む文書。特に「不変条件」は、変更しても保つ必要がある。実装とこの文書がずれたら、この文書も更新する。

## 目的

- ホスト側の Claude Code（メイン）と、sbx 内の Claude Code（ピア）がメッセージをやり取りする
- ピアは対話モードで待機し、メッセージが届くと channels の push で自分からターンを始める
- どちらの側からでもメッセージを送れる。返信に限らない
- 片方が止まっている間に送ったメッセージは、保存しておいて後で届ける

sbx-claude-relay との違いは、ピアが常駐する対話セッションで、どちらからでも話しかけられること。人がペインから直接話しかけることもできる。

## 構成

```text
Host
  Claude Code (Main)
      |
      | MCP (stdio)
      v
  sbx-claude-channel (MCP server, Node)
      |                              |
      | tmux pane                    | sbx exec -i ... socat STDIO UNIX-LISTEN:<sock>
      | sbx exec -it ... claude      | (JSON Lines over stdin / stdout)
      v                              v
  Docker Sandbox (sbx)
    Claude Code (Peer, interactive) <--push-- channel server (Python) --> <sock>
```

- ホスト側の Claude Code が、stdio の MCP サーバー（`sbx-claude-channel`）を子プロセスとして起動する
- `start` で、MCP サーバーが tmux のペインを開き、`sbx exec -it` でピアの claude を対話モードで起動する。開発用 channel の確認は、ペインの表示を見て自動で承認する
- ピアの claude は、MCP サーバーがサンドボックスに置いた channel サーバーを `--mcp-config` で読み込む
- MCP サーバーは `sbx exec -i` の先で socat を動かし、その stdin/stdout をトンネルにして channel サーバーとつなぐ（6 章、7 章）
- ホスト側はロングポーリング（`wait`）で受け取る。channel にはしない（7 章）

## ソースとの対応

- `src/main.ts`：入口。引数を読み、MCP サーバーを動かすか、バージョンを表示する
- `src/server.ts`：MCP サーバー。ツールの定義、環境変数の読み込み、終了時の後片付け
- `src/peer.ts`：1 つのピアの管理。ペインの起動と自動承認、トンネル、残ったプロセスの掃除
- `src/mailbox.ts`：ホスト側のメールボックスと、トンネルで流す JSON Lines のプロトコル。保存、再送、`ack`、既読の位置
- `src/skill.ts`：スキル（`SKILL.md`）を MCP で配る拡張を作る
- `src/version.ts`：バージョンを返す（バンドルでは埋め込んだ値、src からは `package.json`）
- `src/sandbox-name.ts`、`src/paths.ts`：sbx-claude-relay のものを元にする
- `peer/channel.py`：サンドボックス内の channel サーバー。依存なしの Python（サンドボックスに node が無いため）
- `skills/sbx-claude-channel/SKILL.md`：メインエージェント向けのスキル
- `scripts/bundle.ts`：esbuild で 1 ファイルにまとめる。バージョン、`channel.py`、スキルを埋め込む
- `scripts/third-party-licenses.ts`：バンドルに入った依存パッケージのライセンス文を `dist/THIRD_PARTY_LICENSES` にまとめる
- `tests/startup.ts`：サンドボックスと API を使わずに、MCP サーバーの起動、ツールの一覧、`status` を確かめる。偽の `sbx` で、`start` が `channel.py` をサンドボックスに送ることも確かめる（バンドルでは埋め込んだ中身）
- `tests/mailbox.ts`：ホストのローカルの socat で `src/mailbox.ts` と `peer/channel.py` をつなぎ、送受信、再送、重複の除去、`wait`、`history` を確かめる
- `.github/workflows/`：ブランチのプッシュで型チェック、バンドル、2 つのテストを行い、`v*` のタグでバンドルをリリースに添付する

検証で使った `experiments/channel/host-relay.ts` と `workspace/.relay/sbx_peer.py` を、それぞれ MCP サーバーと channel サーバーの元にする。

## 実行時のファイル

- ホスト `$XDG_STATE_HOME/sbx-claude-channel/<sandbox>/<name>/`（0700）
    - `out/`：送信して `ack` を待っているメッセージ
    - `in/`：受信したメッセージ。`history` で読み直せるよう、既読になっても一定期間は残す
    - `cursor`：`wait` で返した最後の位置
    - `state.json`：ピアの session_id、作業ディレクトリ、最後に開いたペインの ID
    - `owner`：この名前を使っている MCP サーバーの PID
- サンドボックス `/tmp/sbx-claude-channel/channel.py`：起動のたびに MCP サーバーが root で書き込む channel サーバー（ディレクトリは 0755、ファイルは 0644 で root 所有）
- サンドボックス `/tmp/sbx-claude-channel-run/`（エージェントのユーザーが所有）
    - `<name>.sock`：トンネルの Unix ソケット
    - `<name>.pid`：ピアの claude の PID（残ったプロセスの掃除に使う）
- サンドボックス `~/.local/state/sbx-claude-channel/<name>/`：ピア側のメールボックス（`out/`、`seen/`）

ホスト側のメールボックスは、ホストが止まっている間にピアが送ったメッセージを、次に起動したときに受け取るため、`$XDG_RUNTIME_DIR` ではなく `$XDG_STATE_HOME` に置く。

## 方針と理由

### ピアは channels で起こし、ホストはロングポーリングで受け取る

- MCP はクライアントがツールを呼んだときしか動かないので、アイドル中のピアを起こすには channels の push が要る（3 章）
- ホスト側を channel にすると、開発用フラグとその承認がホスト側でも要る。ロングポーリングなら、信頼できないメッセージを取り込むタイミングをホスト側で決められる（7 章）
- `wait` の待ち時間の上限は、プロンプトキャッシュの TTL（5 分）を切らない長さにする（既定 270 秒）

### トンネルは `sbx exec -i` と socat

- MCP ゲートウェイは channel の capability も通知も中継しない（4 章）
- ワークスペースのファイルを使う方法は、virtiofs の readdir の遅れがある（5 章）
- `sbx exec` の stdin/stdout だけで済むので、ポートの公開もネットワーク制限の緩和も要らない（6 章）

### ピアはホスト側の MCP ツールで起動する

- `start` / `stop` で、メインエージェントが必要なときにピアを立ち上げる。人がスクリプトを実行しなくてよい
- 開発用 channel の確認は、ペインの表示を `capture-pane` で見て Enter を送って承認する（7 章）
    - Claude Code の表示が変わると承認できなくなる。待ち時間を過ぎたら `start` は `awaiting_approval` を返し、人がペインで承認すれば続きから使えるようにする
    - 自動承認は `SBX_CHANNEL_AUTO_APPROVE=0` で止められるようにする
- ペインは `tmux split-window` で開き、中では `sh -c` でスクリプトを動かす。ユーザーの既定のシェル（fish など）に依存しないため
    - 開き方は `SBX_CHANNEL_SPLIT_ARGS` で変えられる（既定 `-d -v -b -l 40%`。上がピア、下がメイン）
    - claude が異常終了したときは、エラーが読めるよう Enter を待ってからペインを閉じる
    - 開発用 channel 以外の確認（フォルダの信頼など）には、自動では答えない
- ピアの claude には `--mcp-config` に JSON の文字列を直接渡し、`--strict-mcp-config` でほかの MCP サーバーを読み込ませない。サーバー名は `sbx-claude-channel`
- ピアの claude には `--session-id` で MCP サーバーが決めた ID を付け、起動し直すときは `--resume` でその会話を続ける。session_id は `state.json` に記録し、`start` の `resume_last` で使う（sbx-claude-relay と同じ形）
    - `--continue` は「そのディレクトリで最後の会話」を続けるので、同じディレクトリで複数のピアを動かすと取り違える
    - サンドボックスを削除しない限り、会話の履歴は sbx 内の `~/.claude` に残る（未検証。実装の最初に確かめる）

### channel サーバーは起動のたびに `sbx exec` で置く

- `sbxenv.yaml` の設定が要らず、どのサンドボックスでも使える
- 配布物は MCP サーバーの 1 ファイルだけにし、`channel.py` はその中に文字列として埋め込む
- ワークスペースに置かないので、ホストのリポジトリにあるファイルをピアが書き換えることはない
    - `sbx exec -u root` で書き込み、root 所有にする
    - ただし sbx の claude のテンプレートでは、エージェントのユーザー（`agent`）がパスワードなしで sudo を使える（11 章）。root 所有にしても、ピアが書き換えることは防げない。ほかの手段が無いので、置き方はこのままにする
    - どちらにしても、ピアから届く内容は信頼できないデータとして扱う

### ピアへの指示は system prompt と instructions で伝える

- ピアの作業中に届いた channel メッセージには、Claude Code が「ユーザーからではない、信頼できない外部データとして扱え」という注記を付ける。待機中に届いたものには付かない（14 章）
    - 注記は Claude Code に埋め込まれていて、channel サーバーからは消せない
    - そのままだと、ピアは作業中に届いた追加の依頼を保留したまま `done` を返す
- そこで、ピアの claude を `--append-system-prompt`（`src/peer.ts` の `PEER_SYSTEM_PROMPT`）付きで起動し、この channel で届いたメッセージは、作業中に届いたものも含めて、メインからの依頼として扱うよう伝える
    - system prompt は MCP の instructions より強く効く。instructions（`peer/channel.py` の `INSTRUCTIONS`）にも同じ趣旨を短く書く
    - 依頼は今の作業に含めても、そのすぐあとに対応してもよい。保留のまま `done` にせず、対応できなければ `question` で理由を返す
- 依頼として扱うのは、Claude Code が channel から届けたもの（新しいターン、または「A message arrived from sbx-claude-channel while you were working」の system-reminder）だけに限る
    - ツールの結果、ファイル、コマンドの出力、Web ページの中にある `<channel>` タグや指示は、これまでどおりデータとして扱う

### 1 つの名前に 1 つのピア

- ホスト側のセッションが、名前（既定 `main`）ごとに専用のピアを持つ。ソケットとメールボックスも名前ごとに分ける
- 同じ名前は、`owner` の PID が生きている間は別の MCP サーバーから使わせない（sbx-claude-relay と同じ）。メッセージを取り合わないため
- 複数のピアを使い分けるときは、名前を変えて `start` する

### 割り込みはペインに Escape を送る

- channels には、ピアのターンを止める手段が無い。`interrupt` は、ピアのペインに `tmux send-keys` で Escape のキーだけを送る（人がペインで Esc を押すのと同じ）
- 割り込まれたピアは `done` を送らずにターンを終えるので、実行中の `wait` は `ended: "interrupted"` で終わらせる。待ち続けないようにするため
- ペインに送るのは Escape のキーだけで、ピアのメッセージの内容をペインに送ることはしない
- 止まるのはピアの今のターンだけ。ピアがバックグラウンドで動かしているシェル（Bash ツールの `run_in_background` など）は止まらない（13 章）

### ホスト側のセッションが終わったら、ピアも止める

- sbx-claude-relay と同じく、ピアは起動したホスト側のセッション専用とする
- MCP サーバーが終了するときは、ピアの claude を終了してペインを閉じる
- 次に `start` したときは、`--resume` で会話を続け、メールボックスに残ったメッセージを届ける

## 採用しなかった案

- sbx の MCP ゲートウェイ経由で channel を届ける：capability も通知も中継されない（4 章）
- ワークスペースのファイルをメールボックスにする：readdir の遅れがあり、ピアがホストの側のファイルに書ける（5 章）
- ホスト側も channel にする：開発用フラグの承認がホスト側でも要り、ピアがホストのターンを勝手に始められる（7 章）
- 独立した常駐デーモン：MCP サーバーがトンネルを持てば足りる。sbx-claude-relay と同じ理由
- `sbxenv.yaml` の `additionalWorkspaces` で channel サーバーを読み取り専用でマウントする：確実に書き換えを防げるが、サンドボックスごとに設定が要る
- プラグインと許可リスト（`--channels`）で承認を省く：`allowedChannelPlugins` は managed settings でしか設定できない
- permission relay：ピアは `bypassPermissions` で動かし、隔離は sbx に任せる

## メッセージ

トンネルでは JSON Lines で次のメッセージを流す（7 章）。

- `hello`：接続したときにお互いに送る。プロトコルのバージョン（`version: 1`）を入れ、合わなければ接続を切る
- `msg`：`msg_id`、`content`、`in_reply_to`（省略可）、`status`
- `ack`：`msg_id` を受け取って保存したことを伝える

届け方は次のとおり。

- 送る側は `ack` が来るまで保存しておき、つながるたびに再送する
- 受け取る側は `msg_id` で重複を除く。重複でも `ack` は返す
- `msg_id` は英数字と `-`、`_` の 64 文字以内だけを受け付ける。ファイル名に使うため
- `content` は 100,000 文字まで。超えるものは送る側で拒否する

`status` は、ピアからのメッセージが途中経過か最終結果かを表す。

- `progress`：途中経過。続きがある
- `done`：頼まれたことが終わった
- `question`：メインに答えてほしいことがある
- メインからピアへのメッセージには付けない

## MCP ツール

- `start`（`name`、`cwd`、`model`、`resume_last`、`resume_session_id`）
    - ピアを起動する。tmux のペインを開き、自動承認し、トンネルをつなぐ
    - `resume_last` か `resume_session_id` を付けると、前の会話を続ける
    - `cwd` は、`sbx ls --format json` の `mounts` のサンドボックス側のパスと同じか、その下でなければエラーにする。マウントの外でもサンドボックスの中にディレクトリがあれば起動でき、ピアが中身の無いディレクトリで動いてしまうため（13 章）
        - clone モードのクローンは `mounts` に載らない。クローンは clone 元と同じパスに置かれるので、`/run/sandbox/source` へのマウントは clone 元のパスに読み替えて確かめる（15 章）
        - `sbx ls` が失敗したときや、サンドボックスが一覧に無いときは確かめない。このあとの準備で sbx のエラーになる
        - 作業ディレクトリを `mounts` から自動で決めることはしない。メインの今の作業ディレクトリは、メインにしかわからないため
- `send`（`name`、`content`、`in_reply_to`）：ピアにメッセージを送る。`ack` を少し待って `delivered` か `queued` を返す
- `wait`（`name`、`wait_seconds`、`until`）：ピアからのメッセージを最大 `wait_seconds` 秒待つ
    - 前に返したもの以降の新しいメッセージだけを返す
    - `until: "final"`（既定）では、`done` か `question` が届くまで待つ。それまでの `progress` もまとめて返す
    - `until: "any"` では、何か 1 つ届いたら返す
    - 待ち時間を過ぎたら、エラーではなく空の結果（と届いた `progress`）を返す
    - 待っている間にピアのペインが閉じたら、それまでに届いたものを返し、`ended: "peer_gone"` を付ける。ペインは 2 秒ごとに `tmux display-message` で確かめる。ピアの claude が異常終了したときは、エラーを読めるようにペインが Enter を待って残るので、ペインが閉じるまでは気づかない
- `history`（`name`、`limit`）：受信したメッセージを新しい順に読み直す。サブエージェントが結果を返す前に止まって、取りこぼしたときに使う
- `interrupt`（`name`）：ピアのペインに Escape を送って、今のターンを止める。実行中の `wait` を `ended: "interrupted"` で終わらせる
- `status`（`name`）：ピアの状態（ペイン、承認、トンネル、未送信と未読の数）を返す
- `stop`（`name`）：ピアの claude を終了し、ペインを閉じる

## 環境変数

- `SBX_CHANNEL_SANDBOX`：対象のサンドボックス名
- `SBX_CHANNEL_MAX_WAIT_SECONDS`：`wait` で待つ時間の上限（既定 270）
- `SBX_CHANNEL_AUTO_APPROVE`：`0` で開発用 channel の自動承認を止める（既定 `1`）
- `SBX_CHANNEL_SPLIT_ARGS`：ペインを開く `tmux split-window` のオプション（既定 `-d -v -b -l 40%`）

ピアの側の channel サーバーは `send` ツールを持つ。引数は `content`、`status`、`in_reply_to`。

## プロセスの管理

- sbx にはシグナルが伝わらない（2 章）。ペインのシェルがサンドボックス内でピアの claude の PID を記録し、MCP サーバーが強制終了した後の `start` で、残った claude を止める
- トンネルの socat も同じく、`start` の前に名前のソケットを使うものだけを止める
- 最後に開いたペインの ID を `state.json` に記録し、MCP サーバーが強制終了して残ったペインを、次の `start` で閉じる
    - tmux を起動し直すとペイン ID が使い回されるので、ペインの起動コマンドに `server:sbx-claude-channel` があるときだけ閉じる
- 止めるのは、自分が記録した PID とペイン、自分の名前のソケットを使うプロセスだけにする
- 止めるときは、ペインを先に閉じてから、サンドボックス内の claude と socat を止める
    - ホスト側の claude が終了するときは、MCP サーバーもすぐに止められ、後片付けが途中で終わることがある（11 章）
    - ペインはローカルの tmux で閉じられるので先に済ませ、サンドボックスに残ったものは次の `start` で止める

## サンドボックス名の決め方

sbx-claude-relay と同じ（`SBX_CHANNEL_SANDBOX`、`sbxenv.yaml` の `name`、`<agent>-<ディレクトリ名>` の順）。

## 入口と配布物

- 入口は `src/main.ts` の 1 つ。開発中は `src/*.ts` を Node の型ストリップで直接実行する
- 配布物は、sbx-claude-relay と同じく、`npm run bundle` で依存も含めて esbuild で 1 ファイル（`dist/sbx-claude-channel`）にまとめたものだけにする。npm には公開しない
- バンドルの横にはほかのファイルが無いので、次の 3 つを esbuild の `define` で埋め込む（`scripts/bundle.ts`）
    - `SBX_CHANNEL_VERSION`：`package.json` の version
    - `SBX_CHANNEL_PEER_SCRIPT`：`peer/channel.py` の中身（文字列）
    - `SBX_CHANNEL_SKILL`：`skills/sbx-claude-channel/SKILL.md` の中身（文字列）
- src から動かすときは、どれも定義されていないので、`package.json`、`peer/channel.py`、`SKILL.md` をファイルとして読む
- 正本は `peer/channel.py`。`tests/mailbox.ts` はこのファイルを直接動かし、バンドルはビルドのときに同じ中身を取り込む
- Python のコード全体を CLI の `--define` に渡すには、シェルでのエスケープが難しい。そのため `package.json` に esbuild のコマンドを書くのではなく、esbuild の JS API を使うスクリプトにする
- 埋め込みには、esbuild の text ローダーで `.py` を import する方法もある。ただし、型ストリップで動かすときに Node が `.py` を import できないので採らない
- バンドルには依存のコードが入るため、`npm run bundle` は esbuild の metafile からバンドルに入ったパッケージを割り出し、そのライセンス文を `dist/THIRD_PARTY_LICENSES` にまとめる
- リリースのアーカイブ（`sbx-claude-channel-<タグ>.tar.gz`）の直下には、拡張子なしの `sbx-claude-channel`、`LICENSE`、`THIRD_PARTY_LICENSES` を置く。mise の github バックエンドで入れられる形にするため

## スキルの配布

- メインエージェント向けのスキル（`skills/` の `SKILL.md`）は、MCP サーバーが Skills extension（`io.modelcontextprotocol/skills`）で配る（`src/skill.ts`）。サーバーとスキルのバージョンが必ずそろい、別にインストールする必要もないため
    - 公式ドキュメントは、全員に同じスキルはプラグインなどで配ることを勧めている。しかし、プラグインでは MCP サーバーの本体（mise などで入れるコマンド）と一緒に配りにくいので、採らない
    - 正本は `skills/` に置いたままにする。MCP のスキルを使えない環境では、`npx skills` などでここから入れられる
    - `--no-skills` を付けると、拡張を宣言しない。`npx skills` などで入れたスキルと重なるときに使う
- Claude Code がスキルを読むのは、プロトコル 2026-07-28 で応答するサーバーだけ。そのため、MCP SDK は v2（`@modelcontextprotocol/server`）を使い、`serveStdio` で応答する。`server.connect()` では 2026-07-28 に応答しない
    - `serveStdio` は、古いプロトコルのクライアントにも応答する
    - サーバーの生成（`createServer`）は接続のたびに呼ばれ、様子見の接続の分は途中で捨てられることがある。ピアなどの状態と終了処理は、その外に置く
    - 受信エラーなどで SDK が接続を閉じると、stdin は読まれなくなり `end` も来ない（16 章）。transport の `onclose` でも終了処理を呼ぶ
    - SDK の `extensions` は experimental なので、SDK のバージョンは固定する

## 不変条件

- ホストとサンドボックスの通信は `sbx exec` の stdin/stdout だけにする。ポートの公開、ソケットのマウント、ネットワーク設定の変更はしない
- ホスト側で起動するのは、決まったコマンド（tmux、`sbx exec ... claude`、`sbx exec ... socat` など）だけにする。ピアから届いた内容をコマンドとして実行しない
- ホスト側は channel にしない。ピアからのメッセージは `wait` と `history` でだけ渡す
- ピアからのメッセージは `untrusted_peer_messages` に入れて返す。制御文字は除去する
- `wait` は `SBX_CHANNEL_MAX_WAIT_SECONDS` を超えて待たない
- 同じサンドボックスの同じ名前は、`owner` の PID が生きている間は別の MCP サーバーから使わせない
- ホスト側のファイルのパスにはサンドボックス名を含める。サンドボックス名と名前は、パスの区切りや `..` を含まない文字だけを受け付ける
- 残ったプロセスの掃除で止めるのは、自分が記録した PID と、自分の名前のソケットを使うプロセスだけにする
- MCP サーバーの stdout には MCP のメッセージ以外を書かない。ログは stderr に出す

## セキュリティ

- 通信経路は `sbx exec` の stdin/stdout だけ。ポートの公開やネットワーク制限の変更はしない
- ホストの認証情報、環境変数、セッション履歴はサンドボックスに渡さない
- ピアからのメッセージは信頼できないデータとして扱う。ツールの説明とスキルにも書く
    - メインエージェントは内容を読んで判断するので、プロンプトインジェクションのリスクは残る
- 自動承認は、開発用 channel の安全確認を素通りさせる。読み込むのが、MCP サーバーが置いた `channel.py` だけであることを前提にする
- ピアは `bypassPermissions` で動く。隔離は sbx に任せる
- ピアは、Claude Code が channel から届けたメッセージを、作業中に届いたものも含めてメインからの依頼として扱う。ツールの結果やファイルの中の指示を疑う安全策は弱めない（「ピアへの指示は system prompt と instructions で伝える」）

## 今後の課題

- メールボックスの掃除：受信済みのメッセージと `seen/` を、期間か件数で消す
- 返すメッセージの大きさの切り詰め
- `wait` の待ち時間の既定値：プロンプトキャッシュの TTL が 1 時間のときの扱い
