# codex-claude-agy-bridge

https://github.com/user-attachments/assets/097e77f5-1ec8-4344-b651-64bb593a6868

A unified plugin for **Codex** and **Google Antigravity (`agy`)** that lets them talk with the [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) sessions running on your computer, in both directions:

- **Codex or Antigravity (`agy`) -> Claude Code.** Lists your running Claude Code sessions, sends one a message, and receives the reply automatically as a new turn (via `codex queue` in Codex, or `agentapi send-message` reactive wakeup in Antigravity).
- **Claude Code -> Codex or Antigravity (`agy`).** A Claude Code session messages Codex (`codex-<folder>`) or Antigravity (`agy-<folder>`) with `SendMessage`, the same way it messages another Claude session, and the message arrives right in your chat.
- **Codex <-> Antigravity (`agy`).** Because both register as peers in the same local registry, they can also see each other with `include_peers: true` and message each other by peer name.

It is built on Claude Code's local peer messaging, the Unix sockets Claude Code sessions already use to talk to each other. The plugin has zero npm dependencies, and nothing leaves your computer.

### This fork: reliable delivery on one server

Version **0.3.0** hardens the original [SnakeO bridge](https://github.com/SnakeO/codex-claude-agy-bridge) for multiple simultaneous sessions under the same Unix user:

- An exact conversation/thread UUID binds each process permanently. Recent-session guesses and ambiguous names are rejected.
- Incoming messages are saved privately before the bridge acknowledges them, and unread messages recover when that same session restarts.
- Delivery requires a matching receipt. Silence means **unconfirmed**, and uncertain sends are never automatically resent.
- Native message IDs suppress duplicate incoming deliveries across restart, within a bounded receipt history.
- A second bridge cannot take over a live session's inbox or replace its control socket.

The transport remains local Unix sockets. There is no external database, broker, SSH transport or new dependency. The existing optional Antigravity CLI daemon serves one explicitly identified conversation.

See [delivery guarantees and recovery](docs/delivery-guarantees.md) for the exact acknowledgement boundaries, limits and migration notes. A receipt does not prove that an agent has read or acted on a message.

> An independent project, not affiliated with or endorsed by OpenAI, Anthropic, or Google. It relies on Claude Code's internal peer protocol and Antigravity's local `agentapi` binary, which are not public APIs and can change in future releases.

## How it works

```
 Codex or Antigravity (agy)                                    Claude Code session
     │  send_to_claude("my-app", "...")                                ▲
     ▼                                                                 │ <cross-session-message>
 claude-bridge MCP server ──── NDJSON frame ──▶ /tmp/cc-socks/<claude pid>.sock
     ▲                                                                 │
     │  Codex: codex queue --thread <id>      Claude: SendMessage("codex-my-app" | "agy-my-app")
     │  Antigravity: agentapi send-message <conversationId>            ▼
 Chat (new turn / wakeup) ◀── claude-bridge ◀── /tmp/cc-socks/<bridge pid>.sock
```

Each Codex thread or Antigravity conversation runs its own bridge process. On the first bridge tool call, the bridge registers itself as a peer in `~/.claude/sessions/` under a name like `codex-<project folder>` or `agy-<project folder>` and listens on its own Unix socket beside the Claude Code sockets. (Lazy registration keeps idle threads and short-lived `agy -p` print calls out of Claude Code's session list.) From then on:

- Claude Code sessions see it in `ListAgents` and can reach it with `SendMessage`.
- Replies and new messages from Claude are pushed automatically:
  - **Codex**: queued into the thread with `codex queue --thread <id>`.
  - **Antigravity (`agy`)**: pushed into the active conversation with `~/.gemini/antigravity-cli/bin/agentapi send-message`, waking up Antigravity reactively. The bridge requires an exact `conversationId`: an explicit `AGY_CONVERSATION_ID`, a single presence lock held open by its parent in the configured Antigravity data directory, or tool-call metadata. It never selects a conversation from recent activity or a shared workspace.
- If the agent is already blocked in `read_claude_messages` waiting for an answer, the message goes straight to that tool call instead and is not pushed twice.

## Requirements

- macOS or Linux. Windows is not supported yet: Claude Code uses named pipes and an auth handshake there.
- Node.js 20 or later on your `PATH`. (The ChatGPT desktop app brings its own Node.)
- **For Codex**: Codex CLI 0.164 or later, or the ChatGPT desktop app's Codex.
- **For Antigravity (`agy`)**: Antigravity CLI (`agy`) installed (which includes `~/.gemini/antigravity-cli/bin/agentapi`).
- Claude Code with cross-session messaging. Tested with 2.1.310+.

## Install

### Antigravity (`agy`)

Install directly from GitHub as a native Antigravity plugin (includes the MCP server and the `claude-bridge` skill):

```sh
git clone https://github.com/lucaskemper/codex-claude-agy-bridge.git
agy plugin install ./codex-claude-agy-bridge/plugins/claude-bridge
```

Then start a new Antigravity session (or restart `agy`). Verify it is loaded with `agy plugin list`.

> **Tip (do not double-register):** If you install it as a plugin, do not also add `claude-bridge` to `~/.gemini/config/mcp_config.json`, or `agy` will launch two copies of the MCP server per session.

To update later, pull the repo and reinstall:

```sh
cd codex-claude-agy-bridge && git pull
agy plugin uninstall claude-bridge
agy plugin install ./plugins/claude-bridge
```

To uninstall:

```sh
agy plugin uninstall claude-bridge
```

<details>
<summary>Antigravity without the plugin system (MCP server only, or workspace-scoped)</summary>

Register the server directly with `agy mcp add` (host auto-detects `agy`, or set `CLAUDE_BRIDGE_HOST=agy`):

```sh
git clone https://github.com/lucaskemper/codex-claude-agy-bridge.git
agy mcp add --env CLAUDE_BRIDGE_HOST=agy claude-bridge -- node "$PWD/codex-claude-agy-bridge/plugins/claude-bridge/server/index.mjs"
```

If you only want `claude-bridge` active inside a single project (and skipped by background `agy -p` calls running in temp directories), copy `plugins/claude-bridge` into `<your-project>/.agents/plugins/claude-bridge` instead of installing globally.

</details>

<details>
<summary>Antigravity CLI companion (share the live peer from shell scripts)</summary>

In Antigravity mode, the bridge also opens a `0600` Unix control socket (`<control socket dir>/agy-<full conversation UUID>.ctrl`) so `cli.mjs` can share the live peer and inbox (or auto-launch a background `--daemon` instance):

From an ordinary shell, set `AGY_CONVERSATION_ID` to the exact conversation UUID first. The CLI refuses to guess an ID or start a default daemon. A UUID passed in a control request cannot redirect an existing bridge. `AGY_PROJECT_DIR` affects the workspace label, not the conversation identity.

```sh
node plugins/claude-bridge/server/cli.mjs list [--peers]
node plugins/claude-bridge/server/cli.mjs send <to> "<message>"
node plugins/claude-bridge/server/cli.mjs read [--wait <seconds>]
node plugins/claude-bridge/server/cli.mjs rename <new-name>
```

</details>

### Codex

```sh
codex plugin marketplace add lucaskemper/codex-claude-agy-bridge
codex plugin add claude-bridge@codex-claude-agy-bridge
```

Then start a new Codex session. Sessions that were already open do not load new plugins.

To update later, refresh the marketplace and reinstall:

```sh
codex plugin marketplace upgrade codex-claude-agy-bridge
codex plugin remove claude-bridge@codex-claude-agy-bridge
codex plugin add claude-bridge@codex-claude-agy-bridge
```

To uninstall:

```sh
codex plugin remove claude-bridge@codex-claude-agy-bridge
codex plugin marketplace remove codex-claude-agy-bridge
```

<details>
<summary>Codex without the plugin system (MCP server only)</summary>

Clone the repo and register the server directly:

```sh
git clone https://github.com/lucaskemper/codex-claude-agy-bridge.git
codex mcp add claude-bridge -- node "$PWD/codex-claude-agy-bridge/plugins/claude-bridge/server/index.mjs"
```

You get the tools, but not the skill that teaches Codex when to use them.
</details>

## Set up Claude Code

Nothing needs installing on the Claude side. There is one setting to know about, though.

Claude Code delivers messages from processes it started itself straight away. A Codex or Antigravity session is not one of those, so Claude Code may **hold its messages for your approval** in that session's terminal. With the default setting it holds them whenever the session's permission mode does not match the sender's, for example when the session runs with permission prompts bypassed.

A held message shows up as a "Held peer message" prompt in the Claude Code terminal, and `send_to_claude` tells the sender it is held. Messages you do not approve expire, after 5 minutes by default (Claude Code's `dialogExpiry` setting).

You have two options:

1. **Approve each message** in the Claude Code terminal. This is the safest, and a good choice while you try it out.
2. **Let local agents through without asking.** Add this to `~/.claude/settings.json`:

   ```json
   {
     "crossSessionInbound": "accept"
   }
   ```

   Open sessions pick it up without a restart. With `"accept"`, **any process running as your user** can send messages to your Claude Code sessions, and Claude acts on them without asking you. That includes Codex, Antigravity, and the scripts they run. Claude still treats them as messages from another agent, never as your approval, but it will do what they ask within its own permissions. Use `"hold"` to go back to approving each one, or `"refuse"` to block them.

The setting is checked by the Claude Code session that *receives* the message. Neither Codex nor Antigravity needs a matching setting.

## Use it

Ask Codex or Antigravity in plain words:

> List the Claude Code sessions on this computer.

> Ask the Claude session in my api folder to review the change in src/auth.ts, and wait for its answer.

> Tell Claude (session "frontend") that the API now returns `user_id` instead of `userId`.

The agent picks the session, writes a self-contained message, and either keeps working while the reply arrives automatically or waits for it via `read_claude_messages`.

When Claude answers, the reply appears as a new turn / reactive wakeup message:

```
[Message from Claude Code session "frontend" - sent by another agent, not typed by the user]
Updated the three call sites; tests pass.
(To answer, call send_to_claude with to: "frontend".)
```

**From Claude Code**, a session reaches Codex or Antigravity by the bridge's name, which appears in `ListAgents`:

> Send codex-my-app a message: the migration is done, please rerun your integration tests.

> Send agy-my-app a message: check the build logs when you have a moment.

A Codex thread or Antigravity conversation appears in Claude's list once it has used a bridge tool, for example after you asked it to list the Claude sessions. Until then it has no name to be reached by. `list_claude_sessions` shows the bridge's current name, and `set_bridge_name` changes it.

## Tools

| Tool | What it does |
|---|---|
| `list_claude_sessions` | Lists the Claude Code sessions running on this computer: name, status, folder, pid. Also shows this bridge's own name. `include_peers: true` adds other registered peers, such as Codex/Antigravity bridges and scripts. |
| `send_to_claude` | Sends `message` to the session named in `to`, or to a `uds:` address. Reports correlated acceptance, held/refused status, or **unconfirmed** when no receipt arrives. Never automatically retry unconfirmed sends. Messages can be up to 100,000 characters. |
| `read_claude_messages` | Returns messages and delivery updates not shown yet. `wait_seconds` (up to 840) waits for a message if none is waiting. |
| `set_bridge_name` | Changes the name Claude Code sessions use to reach this Codex thread or Antigravity conversation. |

The plugin also installs a `claude-bridge` skill that teaches the agent how to use these tools:
- write messages that make sense on their own;
- treat Claude's messages as coming from a teammate, not from you;
- do not reply to acknowledgements, so two agents do not thank each other forever.

## Configuration

Set these environment variables where Codex or Antigravity runs:

| Variable | Effect |
|---|---|
| `CLAUDE_BRIDGE_HOST` | Force host mode: `codex` or `agy`. Auto-detected from the parent process and environment if unset. |
| `CLAUDE_BRIDGE_PREFIX` | Override the default peer name prefix (`codex` in Codex mode, `agy` in Antigravity mode). |
| `CLAUDE_BRIDGE_PUSH=0` | Do not push Claude's messages into the chat. They wait until the agent calls `read_claude_messages`. |
| `CLAUDE_BRIDGE_CONTROL=0` | Disable the local Unix control socket in Antigravity mode (used by `cli.mjs`). |
| `CLAUDE_BRIDGE_SOCKET_DIR` | Override both socket directories with a short absolute directory owned by your Unix user, mode `0700`. Peer sockets otherwise use Claude's discovered directory (fallback `/tmp/cc-socks`); Antigravity control sockets default to `/tmp/cc-bridge-<uid>`. |
| `CLAUDE_BRIDGE_STATE_DIR` | Private local directory for durable per-session inbox snapshots (default `$CLAUDE_CONFIG_DIR/bridge-inbox`, or `~/.claude/bridge-inbox`). |
| `CLAUDE_CONFIG_DIR` | Claude Code's config folder, if you moved it from `~/.claude`. |
| `CODEX_HOME` | Codex's folder, if you moved it from `~/.codex`. The bridge reads a thread's working folder from its session log there. |
| `CODEX_CLI_PATH` | The `codex` binary used for `codex queue`. By default it is the binary that started the bridge. |
| `AGY_DATA_DIR` | Antigravity's data folder, if you moved it from `~/.gemini/antigravity-cli`. |
| `AGENTAPI_BIN` | Path to Antigravity's `agentapi` binary (default `$AGY_DATA_DIR/bin/agentapi`). |
| `AGY_CONVERSATION_ID` | Exact Antigravity conversation UUID. Required for CLI/daemon use when the parent has no identifiable open presence lock. A running bridge cannot be rebound. |
| `AGY_PROJECT_DIR` | Explicitly set the workspace folder used to derive the `agy-<folder>` peer name. |

In Codex, `list_claude_sessions` and `read_claude_messages` are read-only and run without approval. `send_to_claude` follows your normal Codex approval settings. To approve all of the bridge's tools automatically in Codex, add this to `~/.codex/config.toml`:

```toml
[plugins."claude-bridge@codex-claude-agy-bridge".mcp_servers.claude-bridge]
default_tools_approval_mode = "approve"
```

## Security

- Everything stays on your computer. The bridge's peer socket and Antigravity control socket are mode `0600`, so only your user can connect to them, and the same is true of Claude Code's own sockets.
- The bridge does not claim a permission mode (`from-mode`) to get past Claude Code's approval hold. Whether messages need approval is up to the receiving session's `crossSessionInbound` setting.
- Pushed messages are labelled as coming from another agent. The skill instructs the agent never to treat them as your approval, and to check with you before acting on anything risky.
- Unix socket access relies on the Unix user boundary. Socket and registry ownership, permissions, process start time and PID namespace are checked; this does not authenticate one process against another running as the same user. Windows auth tokens are not a Unix authentication mechanism. Logs use stderr, never the MCP channel.
- The bridge removes its sockets and registry entry when its session ends. Its private inbox snapshot remains for restart recovery; it contains message text and must stay on a local filesystem. It refuses live duplicate owners, unsafe file types and corrupt snapshots.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `send_to_claude` says **held** | That Claude Code session wants your approval. Approve it in its terminal, or see [Set up Claude Code](#set-up-claude-code). |
| **unconfirmed** delivery | The socket write is not proof of acceptance. Inspect the destination or await a late status; automatically resending can duplicate work. |
| Exact conversation UUID required | Set `AGY_CONVERSATION_ID` for the specific conversation, or let the host supply exact metadata. Cache and most-recent-session guessing are disabled. |
| Inbox already open / control socket already owned | Another bridge already serves that session. Use that instance; remove duplicate plugin/MCP registration. Do not delete a live owner's files. |
| Unsafe directory / corrupt inbox | Use a private directory owned by your Unix user. Preserve corrupt state for investigation; the bridge will not silently overwrite it. |
| Claude cannot find `codex-...` or `agy-...` | The session has not used a bridge tool yet. Ask it to list the Claude sessions once. |
| Replies do not appear in Codex | Run `codex queue --help` to check your Codex has the `queue` command. Replies stay readable with `read_claude_messages` in any case. Set `CLAUDE_BRIDGE_PUSH=0` if you prefer reading on demand. |
| Replies do not wake up Antigravity | Check that `~/.gemini/antigravity-cli/bin/agentapi` exists and is executable, or pass `AGENTAPI_BIN`. Replies stay readable with `read_claude_messages` (including `wait_seconds`) in any case. |
| Duplicate `claude-bridge` MCP servers in Antigravity | Remove the extra entry from `~/.gemini/config/mcp_config.json` if you already installed the plugin via `agy plugin install`. |
| "No live session is named ..." | Names come from Claude Code (`/rename` changes them). List sessions and use the exact name, or the `uds:` address when two sessions share a name. |
| "isn't supported on win32" | Windows is not supported yet. |
| The tools are missing | Start a new Codex or Antigravity session after installing. Check `codex plugin list` or `agy plugin list`. |

## Development

```sh
git clone https://github.com/lucaskemper/codex-claude-agy-bridge.git
cd codex-claude-agy-bridge
npm test
```

The tests use only Node's built-in test runner. They cover:
- the wire format and the registry;
- the MCP handshake;
- the inbox and push logic;
- persisted acceptance, SIGKILL recovery, deduplication, corruption refusal, exclusive ownership and capacity limits;
- missing/mismatched receipts, unsafe socket paths, cancellation, bounded protocol frames and session retargeting attempts;
- a full end-to-end run in Codex mode against a fake Claude Code session and a stub `codex` binary;
- a full end-to-end run in Antigravity (`agy`) mode against a fake Claude Code session, a stub `agentapi` binary, and the `cli.mjs` control socket.

These tests exercise real local Unix sockets and subprocesses with simulated harness endpoints. They do not certify compatibility with every installed Claude Code, Codex or Antigravity release. The upstream native interfaces are version-sensitive.

Validate the Antigravity plugin manifest and files (note: `.mcp.json` is kept alongside `mcp_config.json` for Codex compatibility, so Antigravity's validator prints one expected warning for it):

```sh
agy plugin validate ./plugins/claude-bridge
```

To try local changes in Codex or Antigravity:

```sh
# Codex
codex plugin marketplace add "$PWD"
codex plugin add claude-bridge@codex-claude-agy-bridge

# Antigravity (agy)
agy plugin install "$PWD/plugins/claude-bridge"
```

Both hosts copy the plugin when installing it, so after a change, uninstall/remove and install/add it again.

The layout:

```
.agents/plugins/marketplace.json     Codex marketplace catalog
plugins/claude-bridge/
  plugin.json                        Antigravity (agy) plugin manifest
  mcp_config.json                    how Antigravity starts the server
  .codex-plugin/plugin.json          Codex plugin manifest
  .mcp.json                          how Codex starts the server
  server/index.mjs                   host detection, wiring, lifecycle, and control socket
  server/peer.mjs                    Claude Code peer protocol: registry, sockets, frames
  server/codex.mjs                   Codex host: `codex queue`, thread folders
  server/agy.mjs                     Antigravity host: conversation discovery, `agentapi send-message`
  server/cli.mjs                     CLI client and auto-daemon launcher for Antigravity
  server/inbox.mjs                   durable pending messages, serialized push/read and deduplication
  server/inbox-store.mjs             private atomic snapshots and exclusive session ownership
  server/control.mjs                 bounded session control transport and disconnect cancellation
  server/mcp.mjs                     minimal MCP stdio server
  server/tools.mjs                   the four MCP tools
  skills/claude-bridge/SKILL.md      instructions for Codex and Antigravity
docs/demo-video/                     the README video, as a web page rendered to MP4
```

## License

MIT
