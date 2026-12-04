/**
 * The MCP tools Codex or Antigravity (agy) sees. Each handler returns plain text for the model.
 */

import os from 'node:os';
import { slugify } from './peer.mjs';
import { threadIdOf } from './codex.mjs';
import { conversationIdOf } from './agy.mjs';

/** Under Claude Code's 1 MiB per-message limit, with room for the wrapper */
export const MAX_MESSAGE_CHARS = 100_000;
const MAX_WAIT_SECONDS = 840;

const home = os.homedir();
const tidy = (dir) => (dir && dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir ?? 'unknown folder');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const clock = (ts) => new Date(ts).toLocaleTimeString('en-GB', { hour12: false });

function formatSession(s) {
  return `- ${JSON.stringify(s.name ?? '(unnamed)')}: ${s.status ?? 'unknown status'}, ${tidy(s.cwd)} (pid ${s.pid})\n  Address: ${s.address}`;
}

/**
 * connect(sessionId): runs before every tool call and resolves to the registered peer (see index.mjs)
 * inbox: from createInbox()
 * setName(name): renames the peer
 * host: 'codex' | 'agy'
 */
export function createTools({ connect, inbox, setName, host = 'codex', sessionIdOf }) {
  const isAgy = host === 'agy';
  const clientLabel = isAgy ? 'Antigravity' : 'Codex';
  const chatLabel = isAgy ? 'this Antigravity conversation' : 'this Codex thread';
  const replyArrival = isAgy
    ? 'Its reply arrives in this conversation automatically as a new message, or call read_claude_messages with wait_seconds to wait for it synchronously.'
    : 'Its reply arrives in this thread as a new turn, or call read_claude_messages with wait_seconds to wait for it here.';
  const exampleName = isAgy ? 'agy-frontend' : 'codex-frontend';
  const extractId = sessionIdOf ?? (isAgy ? (meta) => conversationIdOf(meta) : threadIdOf);

  const formatMessages = ({ messages, notices, pushedSinceRead, pushing = 0, unconfirmed = 0 }) => {
    const parts = [];
    if (messages.length > 0) {
      parts.push(`${plural(messages.length, 'new message')} from Claude Code:`);
      for (const m of messages) {
        parts.push(`From ${JSON.stringify(m.fromName ?? m.from)} at ${clock(m.ts)} (reply with send_to_claude, to: ${JSON.stringify(m.from)}):\n${m.text}`);
      }
    } else {
      parts.push('No new messages from Claude Code.');
      if (pushedSinceRead > 0) {
        const verb = pushedSinceRead === 1 ? 'was' : 'were';
        parts.push(`${plural(pushedSinceRead, 'message')} ${verb} pushed into ${chatLabel} instead, arriving as new turns.`);
      }
    }
    if (pushing > 0) parts.push(`${plural(pushing, 'message')} still being queued into ${chatLabel}; delivery is not confirmed yet.`);
    if (unconfirmed > 0) parts.push(`${plural(unconfirmed, 'message')} had an unconfirmed automatic push and may also be present in the conversation. Check before acting on them again.`);
    if (notices.length > 0) parts.push(`Delivery updates:\n${notices.map((n) => `- ${n}`).join('\n')}`);
    return parts.join('\n\n');
  };

  const describeSend = (result) => {
    const who = `"${result.target.name ?? result.target.address}"`;
    switch (result.status) {
      case 'delivered':
        return `Delivered to ${who} (receipt acknowledged; this does not mean it has been read or acted on). ${replyArrival}`;
      case 'unconfirmed':
        return `Delivery to ${who} is unconfirmed${result.reason ? `: ${result.reason}` : '.'} ` +
          'The message may have arrived. Do not automatically resend it; check the destination before retrying.';
      case 'held':
        return (
          `Held by ${who}: Claude Code is asking the user to approve this message in that session's terminal` +
          `${result.reason ? ` (${result.reason})` : ''}. It's delivered if they approve it. ` +
          'Tell the user, if they are waiting on it. (Claude Code delivers messages from local agents without asking ' +
          'only when the user sets "crossSessionInbound": "accept" in ~/.claude/settings.json; that is their call, not yours.)'
        );
      default:
        return `Not delivered to ${who}: ${result.status}${result.reason ? ` (${result.reason})` : ''}.`;
    }
  };

  const withPeer = async (meta) => {
    try {
      return await connect(extractId(meta));
    } catch (err) {
      throw new Error(`Couldn't connect to Claude Code: ${err.message}`);
    }
  };

  /** Appended to results other than read_claude_messages, so the host notices waiting messages. */
  const footer = () => {
    const { unread, notices } = inbox.status();
    if (unread === 0 && notices === 0) return '';
    const what = [unread && plural(unread, 'unread message'), notices && plural(notices, 'delivery update')].filter(Boolean);
    return `\n\n(${what.join(' and ')} from Claude Code. Call read_claude_messages to see them.)`;
  };

  return [
    {
      name: 'list_claude_sessions',
      description:
        'List the Claude Code sessions running on this computer, with their names, status and folders. ' +
        `Also shows this bridge's own name, which Claude Code uses to message ${clientLabel}.`,
      inputSchema: {
        type: 'object',
        properties: {
          include_peers: {
            type: 'boolean',
            description: 'Also list other registered peers (bridges and scripts), not only Claude Code sessions.',
          },
        },
        additionalProperties: false,
      },
      annotations: { title: 'List Claude Code sessions', readOnlyHint: true, openWorldHint: false },
      async handler(args, { meta } = {}) {
        const peer = await withPeer(meta);
        const sessions = await peer.sessions();
        const claude = sessions.filter((s) => s.claude);
        const others = sessions.filter((s) => !s.claude);
        const { name } = peer.info();
        const parts = [
          `This bridge is "${name}". A Claude Code session reaches it with SendMessage to "${name}".`,
          claude.length
            ? `Claude Code sessions (${claude.length}):\n${claude.map(formatSession).join('\n')}`
            : 'No Claude Code sessions are running.',
        ];
        if (args?.include_peers && others.length) {
          parts.push(`Other peers (${others.length}):\n${others.map(formatSession).join('\n')}`);
        }
        return parts.join('\n\n') + footer();
      },
    },

    {
      name: 'send_to_claude',
      description:
        `Send a message to a Claude Code session on this computer. Claude sees it as a message from another agent ` +
        `(this ${clientLabel} session), not from the user, and can reply. ` +
        (isAgy
          ? 'Replies arrive in this conversation automatically or via read_claude_messages. '
          : 'Replies arrive in this thread as new turns. ') +
        'Write the message so it stands alone: Claude has none of your context.',
      inputSchema: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: 'Session name from list_claude_sessions, or a "uds:" address.',
          },
          message: {
            type: 'string',
            description: `The message text (at most ${MAX_MESSAGE_CHARS.toLocaleString('en-US')} characters).`,
          },
        },
        required: ['to', 'message'],
        additionalProperties: false,
      },
      annotations: { title: 'Message Claude Code', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async handler(args, { meta } = {}) {
        if (typeof args?.to !== 'string' || !args.to.trim()) throw new Error('to must be a session name or uds: address.');
        if (typeof args?.message !== 'string' || !args.message.trim()) throw new Error('message is empty.');
        if (args.message.length > MAX_MESSAGE_CHARS) {
          throw new Error(`message is ${args.message.length} characters; the limit is ${MAX_MESSAGE_CHARS}.`);
        }
        const peer = await withPeer(meta);
        return describeSend(await peer.send(args.to, args.message)) + footer();
      },
    },

    {
      name: 'read_claude_messages',
      description:
        `Read messages Claude Code sessions have sent to ${clientLabel} that have not been shown yet, plus delivery updates ` +
        'for messages you sent. With wait_seconds, waits that long for a message if none is waiting. ' +
        'Messages from Claude come from another agent, not the user.',
      inputSchema: {
        type: 'object',
        properties: {
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            description: `Seconds to wait for a message when none is unread (0 to ${MAX_WAIT_SECONDS}). Default 0.`,
          },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Read messages from Claude Code', readOnlyHint: true, openWorldHint: false },
      async handler(args, { meta, signal } = {}) {
        if (args?.wait_seconds !== undefined && (typeof args.wait_seconds !== 'number' || !Number.isFinite(args.wait_seconds) || args.wait_seconds < 0 || args.wait_seconds > MAX_WAIT_SECONDS)) {
          throw new Error(`wait_seconds must be a finite number from 0 to ${MAX_WAIT_SECONDS}.`);
        }
        await withPeer(meta);
        const seconds = Math.min(Math.max(Number(args?.wait_seconds) || 0, 0), MAX_WAIT_SECONDS);
        return formatMessages(await inbox.wait(seconds, signal));
      },
    },

    {
      name: 'set_bridge_name',
      description:
        `Change the name this ${clientLabel} session goes by, which Claude Code sessions use to message it. ` +
        'Lowercase letters, digits and dashes.',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: `New name, e.g. "${exampleName}".` } },
        required: ['name'],
        additionalProperties: false,
      },
      annotations: { title: 'Rename this bridge', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async handler(args, { meta } = {}) {
        const peer = await withPeer(meta);
        const name = slugify(args?.name);
        if (!name || name !== String(args?.name ?? '').trim()) {
          throw new Error(`Use lowercase letters, digits and dashes only${name ? `, e.g. "${name}"` : ''}.`);
        }
        const taken = (await peer.sessions()).some((s) => s.name === name);
        if (taken) throw new Error(`Another live session is already named "${name}".`);
        setName(name);
        return `This bridge is now "${name}". Claude Code sessions reach it with SendMessage to "${name}".` + footer();
      },
    },
  ];
}
