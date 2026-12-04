/**
 * Antigravity (agy) host helpers:
 * - Detects whether an Antigravity (`agy`) process started this server.
 * - Discovers the parent process working folder (`projectDir`) and active `conversationId`
 *   from one presence lock held by that parent, or an explicit AGY_CONVERSATION_ID.
 *   A shared workspace or a recent-conversation cache is never a session identity.
 * - Pushes incoming messages from Claude Code directly into the active Antigravity conversation
 *   using `~/.gemini/antigravity-cli/bin/agentapi send-message <conversationId> <text>`,
 *   triggering reactive wakeup just like `codex queue` does in Codex.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const QUEUE_TIMEOUT_MS = 30_000;
/** Longer messages stay in the inbox: argv has a size limit, and a turn that long is unwieldy */
export const MAX_PUSH_CHARS = 100_000;
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_PROC_RE = /(?:^|[\\/])(?:agy|antigravity)(?:\b|$)/i;

export function agyDataDir(env = process.env) {
  return env.AGY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export function defaultAgentApiBin(env = process.env) {
  return env.AGENTAPI_BIN || path.join(agyDataDir(env), 'bin', 'agentapi');
}

export function validateConversationId(id) {
  if (typeof id !== 'string' || !CONV_ID_RE.test(id)) {
    throw new Error('An exact Antigravity conversation UUID is required; set AGY_CONVERSATION_ID or pass conversationId metadata.');
  }
  return id.toLowerCase();
}

/**
 * Short Unix control socket path for an Antigravity conversation (stays well under macOS's 104-byte sun_path limit).
 */
export function controlSocketDir(env = process.env) {
  return env.CLAUDE_BRIDGE_SOCKET_DIR || `/tmp/cc-bridge-${process.getuid()}`;
}

/** Refuse shared or symlinked control directories rather than changing their permissions. */
export function ensureControlSocketDir(env = process.env) {
  const dir = controlSocketDir(env);
  if (!path.isAbsolute(dir)) throw new Error('CLAUDE_BRIDGE_SOCKET_DIR must be an absolute path.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Control socket directory must be owned by this user, mode 0700, and not a symlink: ${dir}`);
  }
  return dir;
}

export function controlSocketPathFor(conversationId, env = process.env) {
  const dir = controlSocketDir(env);
  if (!path.isAbsolute(dir)) throw new Error('CLAUDE_BRIDGE_SOCKET_DIR must be an absolute path.');
  const socketPath = path.join(dir, `agy-${validateConversationId(conversationId)}.ctrl`);
  if (Buffer.byteLength(socketPath) > 103) {
    throw new Error('Control socket path is too long; set CLAUDE_BRIDGE_SOCKET_DIR to a shorter private directory.');
  }
  return socketPath;
}

/** Only descriptors held by the parent in this host's actual presence directory count. */
function conversationFromFiles(files, env) {
  const dir = path.resolve(agyDataDir(env), 'presence');
  const ids = new Set();
  for (const file of files) {
    if (path.dirname(file) !== dir || !file.endsWith('.lock')) continue;
    const id = path.basename(file, '.lock');
    if (!CONV_ID_RE.test(id)) continue;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.uid === process.getuid()) ids.add(id.toLowerCase());
    } catch {
      // A deleted presence file cannot establish identity.
    }
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

async function inspectParentProcess(pid, platform, env) {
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
    const conversationId = conversationFromFiles(fdNames, env);
    return { exe, cwd, command: cmdline, conversationId };
  }

  const [exe, command, lsofOut] = await Promise.all([
    execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => undefined),
    execFileAsync('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => ''),
    execFileAsync('lsof', ['-a', '-p', String(pid), '-Fn'], { timeout: 3000 }).then((r) => r.stdout, () => ''),
  ]);

  let cwd;
  const files = [];
  const lines = lsofOut.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === 'fcwd' && lines[i + 1]?.startsWith('n')) {
      cwd = lines[i + 1].slice(1);
    }
    if (line.startsWith('n')) {
      files.push(line.slice(1));
    }
  }
  return { exe, cwd, command, conversationId: conversationFromFiles(files, env) };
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
      execFileAsync('ps', ['-o', 'comm=', '-p', String(ppid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => ''),
      execFileAsync('ps', ['-o', 'command=', '-p', String(ppid)], { timeout: 3000 }).then((r) => r.stdout.trim(), () => ''),
    ]);
    return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(command);
  } catch {
    return false;
  }
}

/**
 * Compatibility helper: neither cached workspaces nor globally visible presence files
 * establish which conversation owns this process, even when only one is visible.
 */
export function fallbackConversationInfo(preferredCwd) {
  return { conversationId: undefined, cwd: preferredCwd };
}

/**
 * Inspect the Antigravity process that started this bridge.
 */
export async function inspectHost({ ppid = process.ppid, platform = process.platform, env = process.env } = {}) {
  const agentApiBin = defaultAgentApiBin(env);
  const explicitId = env.AGY_CONVERSATION_ID === undefined ? undefined : validateConversationId(env.AGY_CONVERSATION_ID);
  let info = {};
  try {
    info = await inspectParentProcess(ppid, platform, env);
  } catch {
    // Discovery failure must never select another conversation.
  }

  const conversationId = explicitId || info.conversationId;
  let projectDir = env.AGY_PROJECT_DIR || info.cwd;

  if (conversationId && !projectDir) {
    projectDir = await conversationCwd(agentApiBin, conversationId);
  }

  return {
    agentApiBin,
    conversationId,
    projectDir: projectDir || process.cwd(),
  };
}

export function conversationIdOf(meta, fallbackId) {
  const conversationId = meta?.conversationId === undefined ? undefined : validateConversationId(meta.conversationId);
  const threadId = meta?.threadId === undefined ? undefined : validateConversationId(meta.threadId);
  if (conversationId && threadId && conversationId !== threadId) {
    throw new Error('Conflicting Antigravity conversationId and threadId metadata.');
  }
  const id = conversationId ?? threadId ?? fallbackId;
  return id === undefined ? undefined : validateConversationId(id);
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
      return fileURLToPath(uri);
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
  const id = validateConversationId(conversationId);
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > MAX_PUSH_CHARS) {
    throw new Error('Antigravity push text must be nonempty, contain no NUL, and fit the 100,000-byte argument limit.');
  }
  if (text.startsWith('-')) {
    throw new Error('Antigravity push text must not start with an option; wrap peer messages with formatPush.');
  }
  if (typeof title !== 'string' || title.includes('\0') || Buffer.byteLength(title) > 1024) {
    throw new Error('Invalid Antigravity push title.');
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(agentApiBin, ['send-message', `--title=${title}`, id, text], {
      timeout: QUEUE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    }));
  } catch (err) {
    const uncertain = Boolean(err.killed || err.signal || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    // execFile's default error message contains argv, including the private message.
    const detail = String(err.stderr || err.code || 'command exited unsuccessfully').trim().split('\n').slice(-3).join(' ').slice(0, 512);
    const failure = new Error(`agentapi send-message ${uncertain ? 'completion is unconfirmed' : 'failed'}: ${detail}`);
    if (uncertain) failure.deliveryUncertain = true;
    throw failure;
  }
  // Some agentapi versions report a structured failure without a nonzero exit.
  let result;
  try { result = JSON.parse(stdout); } catch { /* Plain-text success remains compatible. */ }
  for (const value of [result, result?.response]) {
    if (value && (value.error || value.ok === false || value.success === false)) {
      const detail = value.error?.message ?? value.error ?? value.message ?? 'command reported failure';
      throw new Error(`agentapi send-message failed: ${String(detail).slice(0, 512)}`);
    }
  }
}

/** The message Antigravity sees when Claude Code pushes a message. */
export function formatPush(messages) {
  return messages
    .map((m) => {
      const who = m.fromName ?? m.from;
      const to = JSON.stringify(m.from || who);
      return (
        `[Message from Claude Code session "${who}" - sent by another agent, not typed by the user]\n` +
        `${m.text}\n` +
        `(To answer, call send_to_claude with to: ${to}.)`
      );
    })
    .join('\n\n');
}
