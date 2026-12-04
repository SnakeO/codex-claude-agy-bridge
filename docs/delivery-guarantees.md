# Local delivery guarantees and recovery

This bridge connects independent Claude Code, Codex and Antigravity sessions on one machine, under one Unix user. Each bridge process serves one exact host session. There is no cross-machine transport and no database.

## Session identity

Codex must supply a valid thread UUID in each tool call, through `threadId` or `x-codex-turn-metadata.thread_id`. If both are present, they must agree. Antigravity accepts an explicit `AGY_CONVERSATION_ID`, exactly one configured presence file held open by the parent process, or exact conversation metadata on the first tool call. An invalid supplied ID is an error, even when a fallback exists.

Once established, the identity cannot change. Another UUID requires another bridge process. A workspace, recent-conversation cache, newest presence file, process name, or shortened UUID is not sufficient evidence to route replies. `AGY_PROJECT_DIR` and the control request's `cwd` cannot rebind a running session.

Registry discovery checks record ownership, file type, writable permissions, PID/file agreement, advertised process start time, and PID namespace when supplied. Duplicate names are always ambiguous, including a name shared by a Claude session and another bridge. List sessions and select an exact `uds:` address. Incoming reply instructions use that address rather than a potentially reused display name.

## What a receipt means

| Result | Evidence | Next step |
|---|---|---|
| `delivered` | A native `peer_message_status` frame matches the outgoing `msg_id`. A bridge receiver sends this only after synchronous inbox acceptance. | Await the agent's response. This is not proof of reading, execution, or task completion. |
| `held` | A correlated receipt says the receiving Claude session is holding the message. | Its user must decide under that session's existing approval settings. |
| `refused` or another negative status | The receiver supplied a correlated negative receipt. | Inspect the stated reason. |
| `unconfirmed` | Delivery may have happened, but acceptance could not be confirmed. | Check the destination or await a late status before retrying. Do not automatically resend. |
| Failure before connecting/writing | The target could not be resolved, validated or reached. | Correct the target or local configuration. |

Late status updates are correlated against a bounded history of 400 outgoing messages in the current process. They are notices, not durable outbound transactions. Outgoing sends are not persisted or automatically replayed after a sender crash.

The native protocol is not cryptographic authentication between processes belonging to the same Unix user. Any code with that user's privileges is within the same trust boundary. The bridge preserves the receiving harness's approval policy and does not assert a permission mode on the sender's behalf.

## Durable incoming messages

Before accepting its first message, the bridge opens:

```text
~/.claude/bridge-inbox/<host>-<full-session-uuid>.json
```

`CLAUDE_CONFIG_DIR` moves the `.claude` directory. `CLAUDE_BRIDGE_STATE_DIR` overrides just the inbox directory. Use an absolute path on a local filesystem. Linux and macOS are supported; shared/NFS state is not.

State is a bounded JSON snapshot. Updates write a private temporary file, flush it, atomically rename it, and flush the containing directory. Snapshot files use mode `0600`; the state directory and lock directory use `0700`. A live process owns a session's store exclusively, identified by PID and process start time. Restart can reclaim a dead or reused-PID owner without deleting another live owner's lock.

Antigravity control sockets use the same ownership mechanism in a private `<control-socket>.locks` directory. Ownership spans stale-socket recovery, binding and cleanup, so competing bridge processes cannot replace one another's live endpoint. Control ownership is acquired before inbox ownership to keep concurrent startup consistent.

The receiver persists each accepted message and its native ID before acknowledging it. Identity for duplicate suppression is `(sender socket address, native message ID)`. A repeated ID with identical text is acknowledged without another inbox entry; different text with the same ID is refused. Frames lacking a native ID receive a generated internal ID and cannot be deduplicated across retransmissions. A sender whose socket address changes on restart also has a new deduplication identity.

Unread messages recover when the same host/session UUID starts again. Restarting into a different UUID intentionally does not inherit them. Do not delete state or lock directories belonging to a running bridge.

### Delivery boundaries and unavoidable ambiguity

An automatic host push stays pending until `codex queue` or `agentapi send-message` reports success and the bridge commits completion. Pushes run one at a time. A simultaneous manual read cannot consume an in-flight push, and the pushed-message count changes only after success.

If a host command is interrupted, or the host accepts a push but persisting completion fails, the bridge keeps the message readable and marks delivery uncertain. New messages do not automatically retry that ambiguous batch during the same process. Following a crash/restart, pending messages are replayed: a crash after host acceptance but before completion is saved can therefore produce a duplicate. Automatic recovery is at least once around that boundary, not exactly once.

**Manual reads are consuming reads.** `read_claude_messages` commits removal when producing its response. There is no second client acknowledgement. A crash or lost client connection after that commit but before the client observes the response can lose that response. Cancellation observed before consumption leaves the message pending; control-client disconnection cancels a waiting read. No claim is made that returning a tool response proves the model has read or acted on it.

Successful-push counters and delivery notices are transient. Pending messages and the retained incoming-ID history are durable. The bridge does not provide an execution ledger or a task-completion guarantee.

## Resource limits

| Resource | Bound |
|---|---|
| Pending incoming messages per session | 10,000 |
| Retained incoming-ID receipts | 10,000; only completed entries may be evicted |
| Snapshot size | 16 MiB, including receipts |
| Outgoing tool message | 100,000 characters; encoded peer frame must fit 1 MiB |
| Automatic host push argument | 100,000 UTF-8 bytes, including formatting |
| MCP/control request frame | 1 MiB |
| Peer inbound connection | 2 MiB total, at most 64 frames |
| Peer/control incoming connections | 64 each |
| Concurrent MCP calls | 64 |
| Active outgoing peer sends / receipt writes | 200 each |
| In-memory delivery notices | 1,000 entries / 64 KiB, with an explicit overflow summary |

A full inbox or persistence error refuses new messages without evicting unread ones. Expired deduplication history permits a sufficiently old retransmission to appear again. Long messages or an oversized automatic batch remain readable manually. Corrupt state, unsafe permissions and ambiguous lock ownership cause a visible failure; they are not silently reset.

## Upgrading from 0.2.0

1. Install this fork and restart the relevant harness sessions. Plugin hosts copy installed files; pulling the source alone does not upgrade their running copies.
2. Give each Antigravity CLI invocation an exact `AGY_CONVERSATION_ID` when its parent cannot establish that identity. There is no default/latest-conversation fallback.
3. Control sockets use the complete UUID and default to `/tmp/cc-bridge-<uid>`. The peer socket still follows Claude's discovered native directory, with `/tmp/cc-socks` as fallback. A `CLAUDE_BRIDGE_SOCKET_DIR` override applies to both and must be short, absolute, private, and owned by the current user.
4. Use unique display names or exact addresses. A name shared with another bridge no longer chooses an arbitrary session.
5. Treat `unconfirmed` as uncertainty. Older receivers that do not emit status receipts can still accept a message, but the bridge will not invent confirmation.

The 0.2.0 in-memory inbox cannot be migrated after that process has exited. Existing Claude approval settings and harness permissions are not changed by this upgrade.

## Validation scope

The test suite uses real Unix sockets, isolated registries/state directories, subprocesses and stub harness binaries. It covers missing and mismatched receipts, false-success prevention, exact identity, competing owners, process crashes and SIGKILL, persistence errors, corruption, duplicate retransmission, cancelled reads, and protocol resource bounds. Linux server execution and the repository's macOS/Linux CI matrix exercise those mechanisms; actual installed harness compatibility still needs a live smoke test after installation.
