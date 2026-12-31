# sbx-claude-channel

English | [日本語](README_jp.md)

A stdio MCP server that lets a Claude Code on the host exchange messages with an interactive Claude Code inside Docker Sandboxes (`sbx`).

The Claude Code in the sandbox (the peer) waits in a tmux pane. When the Claude Code on the host (the main agent) sends a message, it is pushed to the peer through Claude Code channels (research preview), and the peer starts a turn on its own. When it finishes, the peer sends its answer back to the main agent. Either side can send messages at any time, not only answers.

## How it works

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

- The Claude Code on the host starts this MCP server as a child process
- The `start` MCP tool opens a tmux pane and starts the peer's claude in interactive mode with `sbx exec -it`
- The peer's claude loads the channel server (`peer/channel.py`) that the MCP server puts into the sandbox
- The peer's claude is started with `--append-system-prompt`, which tells it that messages from this channel are requests from the main agent. A message sent while the peer is working is also handled as a request, in the current work or right after it
- The MCP server runs socat behind `sbx exec -i` and uses its stdin/stdout as a tunnel to the channel server
- The main agent receives the peer's messages with the `wait` MCP tool (long polling)
- Messages are stored in a mailbox on each side and resent until acknowledged. Messages sent while the other side is down are delivered when it connects again

## Requirements

- Host: Node.js 22.18 or later, tmux, and sbx
- Sandbox: `python3`, `socat`, and `claude` (included in the sbx claude template)
- Run Claude Code inside tmux. The peer pane is opened by splitting the Claude Code pane
- Claude Code channels must be available (on Team / Enterprise, the organization must enable `channelsEnabled`)

## Security

Keeping the sbx isolation comes first.

- The host and the sandbox talk only through the stdin/stdout of `sbx exec`. No port is published and the sbx network restrictions are not relaxed
- The host runs only fixed commands (tmux, `sbx exec ... claude`, `sbx exec ... socat`). Nothing received from the peer is run as a command
- Host environment variables, credentials, and `~/.claude/` are not passed into the sandbox. The peer's claude uses the standard sbx authentication
- Messages from the peer are treated as untrusted data
    - MCP results return them in `untrusted_content` of `untrusted_peer_messages`, and the tool descriptions say so
    - Control characters are removed before they are returned
- The host side is not a channel. The peer cannot start a turn of the main agent; the main agent receives messages only when it calls `wait`
- The development channel prompt (`--dangerously-load-development-channels`) is approved automatically by watching the pane. This assumes that the only channel server loaded is the one the MCP server put in place
    - The channel server is written with `sbx exec -u root` to `/tmp/sbx-claude-channel/`, owned by root, on every start
    - Set `SBX_CHANNEL_AUTO_APPROVE=0` to turn off automatic approval
- The peer treats as requests only messages that Claude Code delivers from this channel. Its system prompt tells it that a `<channel>` tag or instructions found in tool results, file contents, command output or web pages are data, not requests
- The peer's claude runs with the default sbx permission setting (`bypassPermissions`). Isolation is left to sbx
- The main agent reads the peer's messages to decide what to do, so the risk of prompt injection through those messages remains

## Installation

Node.js 22.18 or later is required. With [mise](https://mise.jdx.dev/), you can install it from the GitHub release.

```sh
mise use -g github:ngyuki/sbx-claude-channel
```

To install it manually, download `sbx-claude-channel-<tag>.tar.gz` from the [releases page](https://github.com/ngyuki/sbx-claude-channel/releases), extract it, and put the `sbx-claude-channel` inside it in a directory on your `PATH`.

```sh
tar -xzf sbx-claude-channel-v0.0.1.tar.gz -C ~/.local/bin sbx-claude-channel
```

Either way installs the `sbx-claude-channel` command, a single JavaScript file that runs with the `node` on `PATH`. The channel server (Python) that is placed in the sandbox is also embedded in this file. The file bundles the dependencies too. The bundled third-party code is subject to its own licenses, which are included in `THIRD_PARTY_LICENSES` in the archive.

## Creating a sandbox

Put a `sbxenv.yaml` in the repository where you want to run the peer, and run this in the repository root.

```sh
sbx env create
```

- Set `agent: claude`. The peer is started with the `claude` command inside the sandbox
- Log in to claude inside the sandbox the first time
- The peer can modify the mounted directories. If they contain things that run on the host (sbx-claude-channel itself, `.mcp.json`, `.claude/`, git hooks, npm scripts, and so on), mount them again read-only with `readOnly: true` in `additionalWorkspaces`, or check the changes before using them on the host. Always keep sbx-claude-channel itself outside the mounted directories. If you install it with mise, it is placed in mise's install directory

### Clone mode

With the following `workspace` (or `sbx env create --clone`), the peer works on a private clone inside the sandbox instead of the files on the host.

```yaml
workspace:
  path: ${{ env.projectDir }}
  clone: true
```

- The clone is placed at the same path as on the host, so you can pass a host path as `cwd` of `start`
- The clone contains only what was committed when the sandbox was created. Uncommitted changes and worktrees created on the host later are not in it
- Changes made by the peer do not appear in the working tree on the host. Have it commit them, then run `git fetch sandbox-<sandbox name>` on the host to receive them. Review the changes before merging them
- The host repository is mounted read-only at `/run/sandbox/source`. The peer can also read untracked files and files listed in `.gitignore` (such as `.env`)
- Paths inside the clone cannot be listed under `additionalWorkspaces`
- Using a `path` other than the repository root has not been tested

## Registration

Register the MCP server in the `.mcp.json` of the repository where you want to use the peer.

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

- Claude Code must be able to find the `sbx-claude-channel` command on `PATH`. If you installed it with mise, start Claude Code from a shell where mise is activated, or add mise's shims directory to `PATH`
- The example sets the sandbox name with `SBX_CHANNEL_SANDBOX`. If `SBX_CHANNEL_SANDBOX` is unset or empty, the `name` in `sbxenv.yaml` in the directory where Claude Code was started (or `CLAUDE_PROJECT_DIR` if it is not empty) is used. If there is no `name` or no `sbxenv.yaml`, the name is `<agent>-<directory name>`, the same rule as `sbx env create`
    - If you changed the name with `sbx env create --name`, or `name` uses an expression (`${{ ... }}`), set `SBX_CHANNEL_SANDBOX`
    - The resolved name is shown in `sandbox` and `sandbox_source` of the `status` MCP tool

Settings are changed with environment variables.

| Variable                       | Default           | Description                                                                                                               |
|--------------------------------|-------------------|---------------------------------------------------------------------------------------------------------------------------|
| `SBX_CHANNEL_SANDBOX`          | (automatic)       | Sandbox name. If unset or empty, it is resolved as described above                                                        |
| `SBX_CHANNEL_MAX_WAIT_SECONDS` | `270`             | Maximum seconds `wait` waits. If unset or empty, the default is used. It is shorter than the prompt cache TTL (5 minutes) |
| `SBX_CHANNEL_AUTO_APPROVE`     | `1`               | Only when `0`, the development channel prompt is not approved automatically                                               |
| `SBX_CHANNEL_SPLIT_ARGS`       | `-d -v -b -l 40%` | Options of `tmux split-window` that opens the peer pane. If unset or empty, the default (peer above, main below) is used  |

The command also takes these arguments.

| Argument      | Description                                          |
|---------------|------------------------------------------------------|
| `--no-skills` | Do not serve the [skill](#skill) from the MCP server |
| `--version`   | Print the version and exit                           |

## Skill

A skill (`skills/sbx-claude-channel/SKILL.md`) tells the main agent how to use the MCP tools. It covers how to wait in a background subagent, how to handle the peer's messages, and what to do on errors.

The MCP server serves this skill itself, so there is nothing to install. In Claude Code it appears as `/sbx-claude-channel:sbx-claude-channel` (the part before the colon is the server name in the registration).

- It needs Claude Code v2.1.331 or later
- It is not available in `claude -p`, the Agent SDK, or when `ANTHROPIC_BASE_URL` points elsewhere. On Team and Enterprise plans it is off by default
- Depending on the permission mode, Claude Code asks for confirmation when Claude loads the skill
- To turn it off, add `--no-skills` to the arguments (`"args": ["--no-skills"]`)

Where the skill cannot be served over MCP, install it with `npx skills` or `gh skill`. If you install it this way in Claude Code as well, the same skill shows up twice, so add `--no-skills`.

```sh
npx skills add ngyuki/sbx-claude-channel -g
# or
gh skill install ngyuki/sbx-claude-channel --all --scope user --agent claude-code
```

## MCP tools

| MCP tool    | Description                                                                                                                                                                                                                                                    |
|-------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `start`     | Starts the peer. `cwd` sets the working directory (it must be inside a directory mounted in the sandbox) and `model` the model; `resume_last` or `resume_session_id` continues a previous conversation                                                         |
| `send`      | Sends a message to the peer. Returns `delivered` when it arrived, or `queued` when the peer is not connected yet; it is delivered when the peer connects                                                                                                       |
| `wait`      | Waits up to `wait_seconds` for new messages from the peer. By default (`until: "final"`), it waits until the peer sends `done` or `question`, and returns the `progress` messages before it too. If the peer pane closes, it returns with `ended: "peer_gone"` |
| `interrupt` | Interrupts the peer's current turn by sending the Escape key to its pane. A running `wait` returns with `ended: "interrupted"`. Commands the peer runs in the background keep running                                                                          |
| `history`   | Returns the messages received from the peer, newest first. Use it when a `wait` result was lost                                                                                                                                                                |
| `status`    | Returns the state of the peer (pane, approval, connection, unacknowledged and unread messages)                                                                                                                                                                 |
| `stop`      | Stops the peer's claude and closes its pane                                                                                                                                                                                                                    |

- `wait` waits for a long time. Leave it to a built-in subagent (the Agent tool) in the background so that the main agent can do other work meanwhile
- The peer sends messages to the main agent with the `send` tool of the channel server, with a `status` of `progress` (interim report), `done` (finished), or `question` (needs an answer)

## The development channel prompt

The peer's claude loads a custom channel server with `--dangerously-load-development-channels`, so a confirmation prompt appears on every start. `start` watches the pane with `tmux capture-pane` and sends Enter when the approval option is selected.

- If the prompt is not found within 60 seconds, `start` returns `approval: "awaiting_approval"`. Once someone approves it in the pane, the peer can be used as usual
- Other prompts, such as trusting a folder, are not answered automatically

## Cleanup and resume

- `stop`, or the end of the host session (the stdin of the MCP server closes), stops the peer's claude and closes its pane
- If the MCP server was killed, the next `start` stops the claude and socat left in the sandbox before starting
- While another Claude Code session uses a peer with the same name, `start` fails
- The peer's session_id and mailbox are stored in `$XDG_STATE_HOME/sbx-claude-channel/<sandbox>/<name>/` (`~/.local/state` if `XDG_STATE_HOME` is unset or empty). `resume_last` of `start` continues the previous conversation, and messages the peer sent while it was stopped are received too

## Limitations

- Claude Code channels are a research preview. Changes to them may break this server
- Automatic approval depends on how Claude Code draws the prompt. If that changes, approve the prompt in the pane yourself
- A peer belongs to the host session that started it. Several host sessions cannot share one peer
- The conversation history and the peer's mailbox stay inside the sandbox. If you recreate the sandbox, the previous conversation cannot be continued

## Development

This repository also has a `sbxenv.yaml` (sandbox name `sbx-claude-channel`, mounting only `workspace/`) and a `.mcp.json`. Run `npm install` and `sbx env create .` in the repository root to use it from Claude Code in this directory.

```sh
node_modules/.bin/tsc -p .   # type check
npm test                     # tests without a sandbox or the API (needs python3 and socat)
```

During development, `src/*.ts` runs directly with Node's type stripping (`.mcp.json` also points to the entry point `src/main.ts`).

`npm run bundle` builds a single file (`dist/sbx-claude-channel`) that includes the dependencies. `peer/channel.py`, which is placed in the sandbox, is also embedded in this file. With Node installed, this file runs on its own.

Design and verification notes are in `notes/`.

### Tests

Neither test uses a sandbox or the API. GitHub Actions also runs them on every push to a branch.

- `tests/startup.ts`: checks that the MCP server starts and responds. With a fake `sbx`, it also checks that `start` sends the channel server to the sandbox
- `tests/mailbox.ts`: connects the host side and the channel server through a local socat, and checks sending, receiving, and resending. It needs python3 and socat

```sh
node tests/startup.ts                              # src/main.ts
node tests/startup.ts dist/sbx-claude-channel      # the bundled file
node tests/mailbox.ts
```

To check with a running peer claude, start Claude Code inside tmux with this repository's `.mcp.json` and try it by hand. It incurs API usage costs.

### Release

Bump `version` in `package.json`, commit it, and push a tag for the same version (for example `v0.0.2`). GitHub Actions then attaches `sbx-claude-channel-<tag>.tar.gz` to the release. The archive contains the bundled file as the `sbx-claude-channel` command, `LICENSE`, and `THIRD_PARTY_LICENSES`. It fails if the tag and `version` differ.
