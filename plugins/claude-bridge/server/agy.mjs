/**
 * Antigravity (agy) host helpers:
 * - Detects whether an Antigravity (`agy`) process started this server.
 * - Discovers the parent process working folder (`projectDir`) and active `conversationId`
 *   (from `lsof` / `/proc/<pid>/fd` on `~/.gemini/antigravity-cli/presence/<id>.lock`
 *   or `~/.gemini/antigravity-cli/cache/last_conversations.json`).
 * - Pushes incoming messages from Claude Code directly into the active Antigravity conversation
 *   using `~/.gemini/antigravity-cli/bin/agentapi send-message <conversationId> <text>`,
 *   triggering reactive wakeup just like `codex queue` does in Codex.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const QUEUE_TIMEOUT_MS = 30_000;
/** Longer messages stay in the inbox: argv has a size limit, and a turn that long is unwieldy */
export const MAX_PUSH_CHARS = 100_000;
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCK_RE = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const AGY_PROC_RE = /(?:^|[\\/])(?:agy|antigravity)(?:\b|$)/i;

export function agyDataDir(env = process.env) {
  return env.AGY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export function defaultAgentApiBin(env = process.env) {
  return env.AGENTAPI_BIN || path.join(agyDataDir(env), 'bin', 'agentapi');
}

/**
 * Short Unix control socket path for an Antigravity conversation (stays well under macOS's 104-byte sun_path limit).
 */
export function controlSocketDir(env = process.env) {
  return env.CLAUDE_BRIDGE_SOCKET_DIR || '/tmp/cc-socks';
}

export function controlSocketPathFor(conversationId, env = process.env) {
  const dir = controlSocketDir(env);
  const key = conversationId ? String(conversationId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 12) : 'default';
  return path.join(dir, `agy-${key || 'default'}.ctrl`);
}

async function inspectParentProcess(pid, platform) {
  if (platform === 'linux') {
    const [exe, cwd, cmdline, fdNames] = await Promise.all([
      fs.promises.readlink(`/proc/${pid}/exe`).catch(() => undefined),
      fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => undefined),
      fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
      fs.promises
        .readdir(`/proc/${pid}/fd`)
        .then((fds) => Promise.all(fds.map((fd) => fs.promises.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))))
        .catch(() => []),
    ]);
    const lockLine = fdNames.find((p) => LOCK_RE.test(p));
    const conversationId = lockLine ? LOCK_RE.exec(lockLine)?.[1] : undefined;
    return { exe, cwd, command: cmdline, conversationId };
  }

  const [exe, command, lsofOut] = await Promise.all([
    execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => undefined),
    execFileAsync('ps', ['-o', 'command=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => ''),
    execFileAsync('lsof', ['-a', '-p', String(pid), '-Fn'], { timeout: 3000 }).then((r) => r.stdout, () => ''),
  ]);

  let cwd;
  let conversationId;
  const lines = lsofOut.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === 'fcwd' && lines[i + 1]?.startsWith('n')) {
      cwd = lines[i + 1].slice(1);
    }
    if (line.startsWith('n')) {
      const m = LOCK_RE.exec(line.slice(1));
      if (m) conversationId = m[1];
    }
  }
  return { exe, cwd, command, conversationId };
}

/**
 * Returns true if the parent process looks like Antigravity (`agy`).
 */
export async function isAgyParent({ ppid = process.ppid, platform = process.platform } = {}) {
  try {
    if (platform === 'linux') {
      const [exe, cmdline] = await Promise.all([
        fs.promises.readlink(`/proc/${ppid}/exe`).catch(() => ''),
        fs.promises.readFile(`/proc/${ppid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
      ]);
      return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(cmdline);
    }
    const [exe, command] = await Promise.all([
      execFileAsync('ps', ['-o', 'comm=', '-p', String(ppid)]).then((r) => r.stdout.trim(), () => ''),
      execFileAsync('ps', ['-o', 'command=', '-p', String(ppid)]).then((r) => r.stdout.trim(), () => ''),
    ]);
    return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(command);
  } catch {
    return false;
  }
}

/**
 * Fallback lookup for conversationId and cwd from Antigravity's presence locks and cache.
 */
export function fallbackConversationInfo(preferredCwd, env = process.env) {
  const dataDir = agyDataDir(env);
  const lastConvFile = path.join(dataDir, 'cache', 'last_conversations.json');
  const presenceDir = path.join(dataDir, 'presence');

  let lastConversations = {};
  try {
    lastConversations = JSON.parse(fs.readFileSync(lastConvFile, 'utf8')) || {};
  } catch {
    // ignore missing or unreadable cache
  }

  let activeLocks = [];
  try {
    activeLocks = fs
      .readdirSync(presenceDir)
      .filter((f) => f.endsWith('.lock'))
      .map((f) => {
        const id = f.slice(0, -5);
        const stat = fs.statSync(path.join(presenceDir, f));
        return { id, mtimeMs: stat.mtimeMs };
      })
      .filter((item) => CONV_ID_RE.test(item.id))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    // ignore missing presence directory
  }

  const activeSet = new Set(activeLocks.map((l) => l.id));

  if (preferredCwd && lastConversations[preferredCwd]) {
    const id = lastConversations[preferredCwd];
    if (CONV_ID_RE.test(id) && (activeSet.size === 0 || activeSet.has(id))) {
      return { conversationId: id, cwd: preferredCwd };
    }
  }

  if (activeLocks.length > 0) {
    const topId = activeLocks[0].id;
    const matchedCwd = Object.entries(lastConversations).find(([, id]) => id === topId)?.[0];
    return { conversationId: topId, cwd: preferredCwd || matchedCwd };
  }

  return { conversationId: undefined, cwd: preferredCwd };
}

/**
 * Inspect the Antigravity process that started this bridge.
 */
export async function inspectHost({ ppid = process.ppid, platform = process.platform, env = process.env } = {}) {
  const agentApiBin = defaultAgentApiBin(env);
  let info = {};
  try {
    info = await inspectParentProcess(ppid, platform);
  } catch {
    // fall back below
  }

  let conversationId = env.AGY_CONVERSATION_ID || info.conversationId;
  let projectDir = env.AGY_PROJECT_DIR || info.cwd;

  if (!conversationId) {
    const fb = fallbackConversationInfo(projectDir || process.cwd(), env);
    conversationId = fb.conversationId;
    if (!projectDir && fb.cwd) projectDir = fb.cwd;
  }

  if (conversationId && !projectDir) {
    projectDir = await conversationCwd(agentApiBin, conversationId);
  }

  return {
    agentApiBin,
    conversationId: conversationId && CONV_ID_RE.test(conversationId) ? conversationId : undefined,
    projectDir: projectDir || process.cwd(),
  };
}

export function conversationIdOf(meta, fallbackId) {
  const id = meta?.conversationId ?? meta?.threadId ?? fallbackId;
  return typeof id === 'string' && CONV_ID_RE.test(id) ? id : fallbackId;
}

/**
 * Query `agentapi get-conversation-metadata <conversationId>` to resolve its workspace directory.
 */
export async function conversationCwd(agentApiBin, conversationId) {
  if (!CONV_ID_RE.test(conversationId ?? '')) return undefined;
  try {
    const { stdout } = await execFileAsync(agentApiBin, ['get-conversation-metadata', conversationId], {
      timeout: 5000,
    });
    const parsed = JSON.parse(stdout);
    const uri =
      parsed?.response?.conversationMetadata?.metadata?.workspaceUris?.[0] ??
      parsed?.response?.conversationMetadata?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
    if (typeof uri === 'string' && uri.startsWith('file://')) {
      return decodeURIComponent(uri.slice('file://'.length));
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Push `text` into an active Antigravity conversation via `agentapi send-message`.
 */
export async function queueMessage(agentApiBin, conversationId, text, title = 'Claude Code') {
  if (!conversationId) {
    throw new Error('no Antigravity conversationId discovered yet');
  }
  try {
    await execFileAsync(agentApiBin, ['send-message', `--title=${title}`, conversationId, text], {
      timeout: QUEUE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim().split('\n').slice(-3).join(' ');
    throw new Error(`agentapi send-message failed: ${detail}`);
  }
}

/** The message Antigravity sees when Claude Code pushes a message. */
export function formatPush(messages) {
  return messages
    .map((m) => {
      const who = m.fromName ?? m.from;
      return (
        `[Message from Claude Code session "${who}" - sent by another agent, not typed by the user]\n` +
        `${m.text}\n` +
        `(To answer, call send_to_claude with to: "${m.fromName ?? m.from}".)`
      );
    })
    .join('\n\n');
}
