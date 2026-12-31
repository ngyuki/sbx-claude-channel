# sbx-claude-channel

[English](README.md) | 日本語

Docker Sandboxes（`sbx`）の中で対話モードで動く Claude Code と、ホスト側の Claude Code が、メッセージをやり取りするための stdio MCP サーバーです。

サンドボックス内の Claude Code（ピア）は、tmux のペインで待機します。ホスト側の Claude Code（メイン）がメッセージを送ると、Claude Code の channels（research preview）で push され、ピアは自分からターンを始めます。ピアは作業が終わったら、返事をメインに送ります。どちらの側からでも、返事に限らずメッセージを送れます。

## 仕組み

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

- ホスト側の Claude Code が、この MCP サーバーを子プロセスとして起動します
- `start` MCP ツールで、MCP サーバーが tmux のペインを開き、`sbx exec -it` でピアの claude を対話モードで起動します
- ピアの claude は、MCP サーバーがサンドボックスに置いた channel サーバー（`peer/channel.py`）を読み込みます
- ピアの claude は `--append-system-prompt` を付けて起動し、この channel で届いたメッセージがメインからの依頼であることを伝えます。ピアの作業中に送ったメッセージも、今の作業に含めるか、その作業のすぐあとで、依頼として扱います
- MCP サーバーは `sbx exec -i` の先で socat を動かし、その stdin/stdout をトンネルにして channel サーバーとつなぎます
- メインは `wait` MCP ツール（ロングポーリング）でピアからのメッセージを受け取ります
- メッセージは両側のメールボックスに保存し、受け取った確認が来るまで再送します。片方が止まっている間に送ったものも、次につながったときに届きます

## 必要なもの

- ホスト：Node.js 22.18 以降、tmux、sbx
- サンドボックス：`python3`、`socat`、`claude`（sbx の claude のテンプレートには入っています）
- Claude Code は tmux の中で起動します。ピアのペインは、Claude Code のペインを分割して開きます
- Claude Code の channels が使えること（Team / Enterprise では、組織の設定で `channelsEnabled` を有効にする必要があります）

## セキュリティ

sbx による隔離を保つことを優先しています。

- ホストとサンドボックスの通信は `sbx exec` の stdin/stdout だけです。ポートの公開や、sbx のネットワーク制限の緩和はしていません
- ホストで起動するのは、決まったコマンド（tmux、`sbx exec ... claude`、`sbx exec ... socat`）だけです。ピアから届いた内容をコマンドとして実行することはありません
- ホストの環境変数、認証情報、`~/.claude/` は、サンドボックスに渡しません。ピアの claude は sbx 標準の認証を使います
- ピアからのメッセージは信頼できないデータとして扱います
    - MCP の応答では `untrusted_peer_messages` の `untrusted_content` に入れて返し、MCP ツールの説明にもそう書いています
    - 制御文字は取り除いてから返します
- ホスト側は channel にしていません。ピアがメインのターンを勝手に始めることはなく、メインが `wait` を呼んだときだけメッセージを受け取ります
- 開発用 channel の確認画面（`--dangerously-load-development-channels`）は、ペインの表示を見て自動で承認します。読み込むのが、MCP サーバーが置いた channel サーバーだけであることが前提です
    - channel サーバーは、起動のたびに `sbx exec -u root` で `/tmp/sbx-claude-channel/` に root 所有で置きます
    - `SBX_CHANNEL_AUTO_APPROVE=0` で、自動承認を止められます
- ピアが依頼として扱うのは、Claude Code がこの channel から届けたメッセージだけです。ツールの結果、ファイルの内容、コマンドの出力、Web ページの中にある `<channel>` タグや指示は、依頼ではなくデータとして扱うよう、system prompt で伝えています
- ピアの claude は、sbx の既定の権限設定（`bypassPermissions`）で動きます。隔離は sbx に任せています
- メインはピアのメッセージを読んで判断します。メッセージに含まれる指示によるプロンプトインジェクションのリスクは残ります

## インストール

Node.js 22.18 以降が必要です。[mise](https://mise.jdx.dev/) を使うと、GitHub のリリースからインストールできます。

```sh
mise use -g github:ngyuki/sbx-claude-channel
```

手動でインストールするときは、[リリースのページ](https://github.com/ngyuki/sbx-claude-channel/releases)から `sbx-claude-channel-<タグ>.tar.gz` をダウンロードして展開し、中の `sbx-claude-channel` を `PATH` の通ったディレクトリに置きます。

```sh
tar -xzf sbx-claude-channel-v0.0.1.tar.gz -C ~/.local/bin sbx-claude-channel
```

どちらの方法でも `sbx-claude-channel` コマンドが入ります。1 ファイルの JavaScript で、`PATH` にある `node` で動きます。サンドボックスに置く channel サーバー（Python）も、このファイルに埋め込まれています。このファイルには依存パッケージも入っています。依存のコードにはそれぞれのライセンスが適用され、そのライセンス文はアーカイブの `THIRD_PARTY_LICENSES` に入っています。

## サンドボックスの作成

ピアを動かしたいリポジトリに `sbxenv.yaml` を置き、そのリポジトリのルートで以下のコマンドを実行します。

```sh
sbx env create
```

- `agent: claude` を指定します。ピアは、サンドボックスの中の `claude` コマンドで起動します
- サンドボックス内の claude には、初回にログインしておきます
- マウントしたディレクトリは、ピアが書き換えられます。ホストで実行されるもの（sbx-claude-channel 本体、`.mcp.json`、`.claude/`、git の hooks、npm scripts など）がマウント先にあるときは、`additionalWorkspaces` に `readOnly: true` で重ねてマウントするか、ホストで使う前に変更を確認します。sbx-claude-channel 本体は、必ずマウント先の外に置きます。mise で入れれば、mise のインストール先に置かれます

### clone モード

`workspace` を以下のように書くと（`sbx env create --clone` でも同じです）、ピアはホストのファイルではなく、サンドボックスの中の専用のクローンで作業します。

```yaml
workspace:
  path: ${{ env.projectDir }}
  clone: true
```

- クローンはホストと同じパスに置かれるので、`start` の `cwd` にはホストのパスを渡せます
- クローンに入るのは、サンドボックスを作ったときにコミット済みの内容だけです。未コミットの変更や、ホストで後から作った worktree は入りません
- ピアの変更は、ホストの作業ツリーには現れません。コミットさせてから、ホストで `git fetch sandbox-<サンドボックス名>` を実行して受け取ります。取り込む前に変更を確認します
- ホストのリポジトリは、`/run/sandbox/source` に読み取り専用でマウントされます。未追跡のファイルや `.gitignore` に書いたファイル（`.env` など）も、ピアから読めます
- クローンの中に重なるパスは `additionalWorkspaces` に指定できません
- リポジトリのルート以外を `path` に指定したときの動作は確かめていません

## 登録

ピアを使いたいリポジトリの `.mcp.json` に、MCP サーバーを登録します。

```json
{
  "mcpServers": {
    "sbx-claude-channel": {
      "type": "stdio",
      "command": "sbx-claude-channel",
      "env": {
        "SBX_CHANNEL_SANDBOX": "example-project"
      }
    }
  }
}
```

- Claude Code が `PATH` から `sbx-claude-channel` コマンドを見つけられる必要があります。mise で入れたときは、mise を有効にしたシェルから Claude Code を起動するか、mise の shims のディレクトリを `PATH` に入れます
- 例では、対象のサンドボックス名を `SBX_CHANNEL_SANDBOX` で指定しています。`SBX_CHANNEL_SANDBOX` が未設定か空なら、Claude Code を起動したディレクトリ（環境変数 `CLAUDE_PROJECT_DIR` が空でなければそのディレクトリ）の `sbxenv.yaml` の `name` を使います。`name` や `sbxenv.yaml` が無いときは、`sbx env create` と同じ規則で `<agent>-<ディレクトリ名>` にします
    - `sbx env create --name` で名前を変えたときや、`name` に式（`${{ ... }}`）を使っているときは、`SBX_CHANNEL_SANDBOX` で指定します
    - 決まった名前は、`status` MCP ツールの `sandbox` と `sandbox_source` で確認できます

設定は環境変数で変えられます。

| 環境変数                       | 既定値            | 説明                                                                                                                |
|--------------------------------|-------------------|---------------------------------------------------------------------------------------------------------------------|
| `SBX_CHANNEL_SANDBOX`          | （自動）          | 対象のサンドボックス名。未設定か空なら上のとおりに決めます                                                          |
| `SBX_CHANNEL_MAX_WAIT_SECONDS` | `270`             | `wait` で待つ時間の上限（秒）。未設定か空なら既定値を使います。プロンプトキャッシュの TTL（5 分）より短くしています |
| `SBX_CHANNEL_AUTO_APPROVE`     | `1`               | `0` のときだけ、開発用 channel の確認画面を自動で承認しません                                                       |
| `SBX_CHANNEL_SPLIT_ARGS`       | `-d -v -b -l 40%` | ピアのペインを開く `tmux split-window` のオプション。未設定か空なら既定値（上にピア、下にメイン）を使います         |

コマンドライン引数もあります。

| 引数          | 説明                                                  |
|---------------|-------------------------------------------------------|
| `--no-skills` | MCP サーバーから[スキル](#スキル)を配らないようにする |
| `--version`   | バージョンを表示して終わる                            |

## スキル

メインエージェントが MCP ツールを正しく使えるように、スキル（`skills/sbx-claude-channel/SKILL.md`）を用意しています。バックグラウンドのサブエージェントでの待ち方、ピアのメッセージの扱い、エラーのときの対応などを書いています。

スキルは MCP サーバーが配るので、別にインストールする必要はありません。Claude Code では `/sbx-claude-channel:sbx-claude-channel` として見えます（コロンの前は、登録したサーバーの名前です）。

- Claude Code v2.1.331 以降が必要です
- `claude -p`、Agent SDK、`ANTHROPIC_BASE_URL` を変えた環境では使えません。Team と Enterprise のプランでは、既定で無効になっています
- 権限モードによっては、Claude がスキルを読み込むときに確認が出ます
- 無効にするときは、引数に `--no-skills` を付けます（`"args": ["--no-skills"]`）

MCP のスキルを使えない環境では、`npx skills` または `gh skill` でインストールします。Claude Code でこの方法も使うと同じスキルが 2 つ見えるので、`--no-skills` を付けてください。

```sh
npx skills add ngyuki/sbx-claude-channel -g
# or
gh skill install ngyuki/sbx-claude-channel --all --scope user --agent claude-code
```

## MCP ツール

| MCP ツール  | 説明                                                                                                                                                                                                                                            |
|-------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `start`     | ピアを起動します。`cwd` で作業ディレクトリ（サンドボックスにマウントされたディレクトリの中）、`model` でモデルを指定し、`resume_last` か `resume_session_id` で前の会話を続けます                                                               |
| `send`      | ピアにメッセージを送ります。届いたら `delivered`、まだつながっていなければ `queued` を返し、つながったときに届けます                                                                                                                            |
| `wait`      | ピアからの新しいメッセージを、最大 `wait_seconds` 秒待ちます。既定（`until: "final"`）では、ピアが `done` か `question` を送るまで待ち、それまでの `progress` もまとめて返します。ピアのペインが閉じたら、`ended: "peer_gone"` を付けて返します |
| `interrupt` | ピアのペインに Escape のキーを送って、ピアの今のターンを止めます。実行中の `wait` は `ended: "interrupted"` を付けて返ります。ピアがバックグラウンドで動かしているコマンドは止まりません                                                        |
| `history`   | ピアから受け取ったメッセージを、新しい順に返します。`wait` の結果を取りこぼしたときに使います                                                                                                                                                   |
| `status`    | ピアの状態（ペイン、承認、接続、未確認と未読の数）を返します                                                                                                                                                                                    |
| `stop`      | ピアの claude を止め、ペインを閉じます                                                                                                                                                                                                          |

- `wait` は長く待つので、組み込みのサブエージェント（Agent ツール）にバックグラウンドで任せると、待つ間にメインが別の作業をできます
- ピアは、channel サーバーの `send` ツールでメインに送ります。`status` には `progress`（途中経過）、`done`（終わった）、`question`（答えてほしい）のどれかを付けます

## 開発用 channel の確認画面

ピアの claude は、自作の channel サーバーを `--dangerously-load-development-channels` で読み込むので、起動のたびに確認画面が出ます。`start` は、ペインの表示を `tmux capture-pane` で見て、承認の選択肢が選ばれていれば Enter を送ります。

- 60 秒たっても確認画面が見つからないときは、`start` は `approval: "awaiting_approval"` を返します。ペインで人が承認すれば、そのまま使えます
- フォルダの信頼など、ほかの確認画面には自動では答えません

## 後片付けと再開

- `stop` を呼ぶか、ホスト側のセッションが終わる（MCP サーバーの stdin が閉じる）と、ピアの claude を止めてペインを閉じます
- MCP サーバーが強制終了した場合は、次に `start` したときに、サンドボックス内に残った claude と socat を止めてから起動します
- 同じ名前のピアを別の Claude Code のセッションが使っている間は、`start` はエラーになります
- ピアの session_id とメールボックスは、`$XDG_STATE_HOME/sbx-claude-channel/<サンドボックス名>/<名前>/` に保存します（`XDG_STATE_HOME` が未設定か空なら `~/.local/state`）。`start` の `resume_last` で前の会話を続け、止まっている間にピアが送ったメッセージも受け取れます

## 制約

- Claude Code の channels は research preview です。仕様が変わると動かなくなるおそれがあります
- 確認画面の自動承認は、Claude Code の表示に依存しています。表示が変わると承認できなくなります（そのときは人がペインで承認します）
- ピアは、それを起動したホスト側のセッション専用です。複数のホスト側セッションで 1 つのピアを共有することはできません
- 会話履歴とピア側のメールボックスはサンドボックスの中に残ります。サンドボックスを作り直すと、前の会話は続けられません

## 開発

このリポジトリにも `sbxenv.yaml`（サンドボックス名 `sbx-claude-channel`、`workspace/` だけをマウント）と `.mcp.json` があります。リポジトリのルートで `npm install` と `sbx env create .` を実行すれば、このディレクトリで Claude Code から使えます。

```sh
node_modules/.bin/tsc -p .   # 型チェック
npm test                     # サンドボックスと API を使わないテスト（python3 と socat が要る）
```

開発中は `src/*.ts` を Node の型ストリップで直接実行します（`.mcp.json` も入口の `src/main.ts` を指しています）。

`npm run bundle` は、依存も含めて 1 ファイル（`dist/sbx-claude-channel`）にまとめます。サンドボックスに置く `peer/channel.py` も、このファイルに埋め込まれます。Node があれば、このファイルだけで動きます。

設計と検証の記録は `notes/` にあります。

### テスト

どちらも、サンドボックスと API を使いません。GitHub Actions でもブランチへのプッシュのたびに実行します。

- `tests/startup.ts`：MCP サーバーが起動して応答するかを確認します。偽の `sbx` を使って、`start` が channel サーバーをサンドボックスに送るところまでも確かめます
- `tests/mailbox.ts`：ローカルの socat でホスト側と channel サーバーをつなぎ、送受信と再送を確かめます。python3 と socat が要ります

```sh
node tests/startup.ts                              # src/main.ts
node tests/startup.ts dist/sbx-claude-channel      # バンドルしたファイル
node tests/mailbox.ts
```

ピアの claude を動かす確認は、tmux の中で Claude Code をこのリポジトリの `.mcp.json` つきで起動して、手で行います。API の利用料がかかります。

### リリース

`package.json` の `version` を上げてコミットし、同じバージョンのタグ（例：`v0.0.2`）をプッシュすると、GitHub Actions が `sbx-claude-channel-<タグ>.tar.gz` をリリースに添付します。アーカイブには、バンドルしたファイル（`sbx-claude-channel` コマンド）、`LICENSE`、`THIRD_PARTY_LICENSES` が入ります。タグと `version` が違うときは失敗します。
