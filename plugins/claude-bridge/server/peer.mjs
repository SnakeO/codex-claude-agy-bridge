/**
 * Claude Code's local peer protocol: the session registry, the per-session Unix sockets, and the
 * NDJSON frames sessions exchange. Ported from Inspector Jake's session-bridge.ts.
 *
 * Each Claude Code session listens on `<socket dir>/<pid>.sock` and registers itself in
 * `<config dir>/sessions/<pid>.json`, which is how names resolve to sockets. The bridge does the
 * same, so sessions can find it by name and reply to it.
 *
 * This is Claude Code's internal protocol (observed in Claude Code 2.1.303 to 2.1.310), not a
 * public API, so any release can change it.
 */

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

const SEND_TIMEOUT_MS = 5000;
/** Claude Code's own client half-closes this long after writing. */
const HALF_CLOSE_DELAY_MS = 150;
/** How long send() waits for a receipt before reporting delivery as unconfirmed. */
const STATUS_WAIT_MS = 1500;
/** Larger than Claude Code's 1 MiB per-message limit, so a valid frame always fits. */
const MAX_INBOUND_BUFFER = 2 * 1024 * 1024;
const MAX_CONNECTIONS = 64;
const MAX_PENDING_SENDS = 200;
const MAX_RECORD_BYTES = 64 * 1024;
/** Where Claude Code puts its sockets when no live session says otherwise. */
const DEFAULT_SOCKET_DIR = '/tmp/cc-socks';
const WRAPPER_TAG = 'cross-session-message';

const WRAPPER_RE = new RegExp(
  `^<${WRAPPER_TAG}` +
    '(?: from="([^"]+)")?' +
    '(?: from-session="([^"]+)")?' +
    '(?: hop-chain="([^"]+)")?' +
    '(?: from-name="([^"<>\\n\\r]+)")?' +
    '(?: from-mode="([^"]+)")?' +
    '(?: from-plugin="([^"<>\\n\\r]+)")?' +
    `>\\n([\\s\\S]*)\\n</${WRAPPER_TAG}>$`
);

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

/**
 * Address form Claude Code uses for a socket path: `uds:` plus the path, with any byte
 * outside [A-Za-z0-9:_/.\-] percent-encoded.
 */
export function socketAddress(socketPath) {
  const encoded = socketPath.replace(/[^A-Za-z0-9:_/.\\-]/gu, (ch) =>
    Array.from(Buffer.from(ch, 'utf8'), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('')
  );
  return `uds:${encoded}`;
}

/** Socket path of a `uds:` address, or undefined for anything else. */
export function socketPathOf(address) {
  if (typeof address !== 'string' || !address.startsWith('uds:')) return undefined;
  try {
    const decoded = decodeURIComponent(address.slice(4));
    return validSocketPath(decoded) ? path.normalize(decoded) : undefined;
  } catch {
    return undefined;
  }
}

function validSocketPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
}

/** Wrap a body the way Claude Code wraps cross-session messages. */
export function wrapContent(from, fromName, body) {
  const attrs = [`from="${from}"`];
  const name = fromName?.replace(/["<>\n\r]/g, '');
  if (name) attrs.push(`from-name="${name}"`);
  return `<${WRAPPER_TAG} ${attrs.join(' ')}>\n${body}\n</${WRAPPER_TAG}>`;
}

/** One NDJSON line carrying a message. No `from-mode`: the bridge has no permission mode to attest. */
export function encodeFrame(from, fromName, body, msgId = randomUUID()) {
  return (
    JSON.stringify({
      msgV: 1,
      msg_id: msgId,
      type: 'user',
      message: { role: 'user', content: wrapContent(from, fromName, body) },
      priority: 'next',
      from,
    }) + '\n'
  );
}

export function parseWrapper(content) {
  const m = content.match(WRAPPER_RE);
  if (!m) return null;
  return {
    ...(m[1] !== undefined && { from: m[1] }),
    ...(m[2] !== undefined && { fromSession: m[2] }),
    ...(m[4] !== undefined && { fromName: m[4] }),
    ...(m[5] !== undefined && { fromMode: m[5] }),
    ...(m[6] !== undefined && { fromPlugin: m[6] }),
    body: m[7],
  };
}

/**
 * Interpret one line received on the bridge socket:
 * `{kind:'message', message}`, `{kind:'status', status}`, or null for auth lines and anything else.
 */
export function parseFrameLine(line) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return null;
  }
  if (!frame || typeof frame !== 'object') return null;

  if (frame.type === 'user') {
    const content = frame.message?.content;
    if (typeof content !== 'string') return null;
    const wrapped = parseWrapper(content);
    if (wrapped?.from && typeof frame.from === 'string' && wrapped.from !== frame.from) return null;
    if (frame.msg_id !== undefined && (typeof frame.msg_id !== 'string' || !frame.msg_id || frame.msg_id.length > 256)) return null;
    const from = wrapped?.from ?? (typeof frame.from === 'string' ? frame.from : 'unknown');
    return {
      kind: 'message',
      message: {
        ...(frame.msg_id && { id: frame.msg_id }),
        from,
        ...(wrapped?.fromName && { fromName: wrapped.fromName }),
        text: wrapped ? wrapped.body : content,
      },
    };
  }

  if (frame.type === 'control' && frame.action === 'peer_message_status' && typeof frame.status === 'string' && frame.status.length <= 64) {
    return {
      kind: 'status',
      status: {
        status: frame.status,
        ...(typeof frame.reason === 'string' && { reason: frame.reason }),
        ...(typeof frame.orig_msg_id === 'string' && { origMsgId: frame.orig_msg_id }),
      },
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export function registryDirFor(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
}

/** Every well-formed record in the registry, live or not. */
export function readRecords(registryDir) {
  let files;
  try {
    checkDirectory(registryDir);
    files = fs.readdirSync(registryDir).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    try {
      const filePath = path.join(registryDir, file);
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.size > MAX_RECORD_BYTES || !ownedByUs(stat) || (stat.mode & 0o022)) return [];
      const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return record && Number.isSafeInteger(record.pid) && record.pid > 0 && file === `${record.pid}.json` &&
        validSocketPath(record.messagingSocketPath) &&
        (record.procStart === undefined || (typeof record.procStart === 'string' && record.procStart.length > 0)) &&
        (record.pidDomain === undefined || typeof record.pidDomain === 'string') ? [record] : [];
    } catch {
      return []; // torn or foreign file
    }
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Field 22 (starttime, in clock ticks since boot) of /proc/<pid>/stat. The command
 * name in field 2 can contain spaces, so split after its closing parenthesis.
 */
export function parseStatStartTime(stat) {
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

/**
 * Process start time as Claude Code records it (`procStart`). Claude Code re-reads it to decide
 * whether a record is live, so it must match:
 * - macOS: `ps -o lstart=` in UTC, C locale
 * - Linux: the starttime field of /proc/<pid>/stat
 */
export async function readProcStart(pid, platform = process.platform) {
  if (platform === 'linux') {
    return parseStatStartTime(await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8')) ?? '';
  }
  const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    timeout: 2000,
  });
  return stdout.trim();
}

/** Start times of several processes in one `ps` call; pids that are gone are left out. */
export async function readProcStarts(pids, platform = process.platform) {
  const starts = new Map();
  if (pids.length === 0) return starts;
  if (platform === 'linux') {
    await Promise.all(
      pids.map((pid) =>
        readProcStart(pid, platform).then(
          (start) => start && starts.set(pid, start),
          () => {}
        )
      )
    );
    return starts;
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 3000,
    }));
  } catch (err) {
    // ps exits 1 when some pid is gone, but still prints the live ones
    stdout = err.stdout ?? '';
  }
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m) starts.set(Number(m[1]), m[2]);
  }
  return starts;
}

/**
 * The `pidDomain` Claude Code stamps on records; records from another domain are ignored.
 * - macOS: the platform name
 * - Linux (WSL too): platform, machine-id and PID namespace, so containers don't mix
 */
export async function readPidDomain(platform = process.platform) {
  if (platform !== 'linux') return platform;
  const [machineId, pidNamespace] = await Promise.all([
    fs.promises.readFile('/etc/machine-id', 'utf8').then((s) => s.trim(), () => ''),
    fs.promises.readlink('/proc/self/ns/pid').catch(() => ''),
  ]);
  return `linux:${machineId}:${pidNamespace}`;
}

const sameStart = (a, b) => a.replace(/\s+/g, ' ') === b.replace(/\s+/g, ' ');

/**
 * Live sessions in the registry, newest first. A record is live when its pid runs and, if the
 * record has a `procStart`, that pid started at the recorded time (so a reused pid doesn't count).
 * `claude` is true for Claude Code sessions (records with a `kind`); other peers are bridges and scripts.
 */
export async function listSessions({ env = process.env, platform = process.platform, excludePid, readStarts = readProcStarts, pidDomain } = {}) {
  const domain = pidDomain ?? await readPidDomain(platform);
  const records = readRecords(registryDirFor(env)).filter((r) =>
    r.pid !== excludePid && pidAlive(r.pid) && (r.pidDomain === undefined || r.pidDomain === domain)
  );
  let starts;
  try {
    starts = await readStarts(records.map((r) => r.pid), platform);
  } catch {
    starts = new Map(); // A reused PID must not silently become another session.
  }
  return records
    .filter((r) => typeof r.procStart !== 'string' || (starts.has(r.pid) && typeof starts.get(r.pid) === 'string' && sameStart(starts.get(r.pid), r.procStart)))
    .map((r) => ({
      pid: r.pid,
      name: typeof r.name === 'string' ? r.name : undefined,
      cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
      status: typeof r.status === 'string' ? r.status : undefined,
      kind: typeof r.kind === 'string' ? r.kind : undefined,
      version: typeof r.version === 'string' ? r.version : undefined,
      socketPath: r.messagingSocketPath,
      address: socketAddress(r.messagingSocketPath),
      claude: typeof r.kind === 'string',
      updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : 0,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * The session `to` names: an absolute `uds:` address, or a unique registered name.
 * Duplicate names never select an arbitrary process, even if only one is Claude Code.
 */
export function resolveTarget(to, sessions) {
  const target = String(to ?? '').trim();
  const socketPath = socketPathOf(target);
  if (socketPath) {
    return sessions.find((s) => s.socketPath === socketPath) ?? { socketPath, address: target, claude: false };
  }
  if (target.startsWith('uds:')) throw new Error('Invalid Unix socket address: use an absolute path without NUL bytes.');
  const named = sessions.filter((s) => s.name === target);
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    const choices = named.map((s) => `${s.address} (pid ${s.pid}, ${s.cwd ?? 'unknown folder'})`).join('; ');
    throw new Error(`Several sessions are named "${target}". Send to one of their addresses instead: ${choices}`);
  }
  const live = sessions.filter((s) => s.claude && s.name).map((s) => `"${s.name}"`);
  throw new Error(
    `No live session is named "${target}".` +
      (live.length ? ` Claude Code sessions: ${live.join(', ')}.` : ' No Claude Code sessions are running.')
  );
}

/** Lowercase letters, digits and dashes, as Claude Code session names are. */
export function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** `base`, or `base-2`, `base-3`... whichever no live session uses. */
export function uniqueName(base, sessions) {
  const taken = new Set(sessions.map((s) => s.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** The directory Claude Code sessions listen in. Claude Code only replies to sockets inside it. */
export function socketDirFor(sessions) {
  const counts = new Map();
  for (const s of sessions) {
    if (!s.claude) continue;
    const dir = path.dirname(s.socketPath);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? DEFAULT_SOCKET_DIR;
}

// ---------------------------------------------------------------------------
// Peer
// ---------------------------------------------------------------------------

function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function ownedByUs(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

/** Unix socket access is a same-user boundary; this does not authenticate other code run by that user. */
function checkDirectory(dir, create = false) {
  if (!path.isAbsolute(dir)) throw new Error(`Socket and registry directories must be absolute: ${dir}`);
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || !ownedByUs(stat) || (stat.mode & 0o022)) {
    throw new Error(`Unsafe directory ${dir}: it must be owned by this user and not writable by other users.`);
  }
}

function checkSocket(socketPath) {
  if (!validSocketPath(socketPath)) throw new Error('Invalid Unix socket path.');
  checkDirectory(path.dirname(socketPath));
  const stat = fs.lstatSync(socketPath);
  if (!stat.isSocket() || !ownedByUs(stat) || (stat.mode & 0o022)) {
    throw new Error(`Unsafe Unix socket ${socketPath}: expected a socket owned by this user, without other-user write access.`);
  }
  return stat;
}

function removeOwnedFile(file, createdStat) {
  try {
    const current = fs.lstatSync(file);
    if (createdStat && current.dev === createdStat.dev && current.ino === createdStat.ino) fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/** Resolve whether something is accepting connections on a socket path. */
function isSocketLive(socketPath) {
  return new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath);
    let finished = false;
    const done = (live, err) => {
      if (finished) return;
      finished = true;
      probe.destroy();
      if (err) reject(err);
      else resolve(live);
    };
    probe.once('connect', () => done(true));
    probe.once('error', (err) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') done(false);
      else done(undefined, new Error(`Cannot establish whether ${socketPath} is stale: ${err.message}`));
    });
    probe.setTimeout(250, () => done(undefined, new Error(`Cannot establish whether ${socketPath} is stale: connection timed out.`)));
  });
}

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Flush one frame and half-close, as Claude Code's own client does. Delivery receipts
 * arrive on our listening socket, so peer EOF is not part of write completion. Once
 * any write was attempted, a transport failure cannot prove the message was rejected.
 */
function writeFrame(socketPath, frame, outgoing) {
  return new Promise((resolve, reject) => {
    checkSocket(socketPath);
    const conn = net.createConnection(socketPath);
    outgoing?.add(conn);
    conn.once('close', () => outgoing?.delete(conn));
    let settled = false;
    let writeAttempted = false;
    let halfClose;
    const settle = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(halfClose);
      conn.destroy();
      if (error) reject(error);
      else resolve();
    };
    const fail = (detail) => {
      const error = new Error(writeAttempted
        ? `Transport failed after a write attempt: ${detail}`
        : `Could not reach the session: ${detail}`);
      error.deliveryUncertain = writeAttempted;
      settle(error);
    };
    const timer = setTimeout(() => fail('connection timed out'), SEND_TIMEOUT_MS);
    conn.on('connect', () => {
      if (settled) return;
      writeAttempted = true;
      try {
        conn.write(frame, (err) => {
          if (err) return fail(err.message);
          if (settled) return;
          halfClose = setTimeout(() => {
            if (settled) return;
            // The callback establishes local write-side completion, not acceptance.
            // Destroy our remaining read side even if the recipient keeps its side open.
            try {
              conn.end((err) => err ? fail(err.message) : settle());
            } catch (err) {
              fail(err.message);
            }
          }, HALF_CLOSE_DELAY_MS);
        });
      } catch (err) {
        fail(err.message);
      }
    });
    conn.on('error', (err) => fail(err.message));
    conn.on('close', () => {
      if (!settled) fail('connection closed before local write-side completion');
    });
    conn.resume();
  });
}

/**
 * Register this process as a peer session called `name` and listen for messages.
 * Throws when it can't (unsupported platform, socket in use, registry not writable).
 *
 * opts: { name, version, cwd?, onMessage(message), onStatus(status), env?, platform?, pid?,
 *         socketDir?, readProcStart?, readPidDomain?, readStarts?, statusWaitMs? }
 */
export async function createPeer(opts) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const pid = opts.pid ?? process.pid;
  const readStarts = opts.readStarts ?? readProcStarts;
  const statusWaitMs = opts.statusWaitMs ?? STATUS_WAIT_MS;

  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`Claude Code peer messaging isn't supported on ${platform} yet (macOS and Linux only).`);
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid peer PID.');

  let procStart;
  let pidDomain;
  try {
    procStart = await (opts.readProcStart ?? ((p) => readProcStart(p, platform)))(pid);
    if (!procStart) throw new Error('empty process start time');
    pidDomain = await (opts.readPidDomain ?? (() => readPidDomain(platform)))();
  } catch (err) {
    throw new Error(`Could not read this process's identity: ${err.message}`);
  }

  const sessionsNow = () => listSessions({ env, platform, excludePid: pid, readStarts, pidDomain });
  const registryDir = registryDirFor(env);
  const registryFile = path.join(registryDir, `${pid}.json`);
  const configuredSocketDir = opts.socketDir ?? env.CLAUDE_BRIDGE_SOCKET_DIR ?? socketDirFor(await sessionsNow());
  if (!path.isAbsolute(configuredSocketDir)) throw new Error('The socket directory must be an absolute path.');
  const socketDir = path.resolve(configuredSocketDir);
  const socketPath = path.join(socketDir, `${pid}.sock`);
  const from = socketAddress(socketPath);

  let name = opts.name;
  let cwd = opts.cwd ?? process.cwd();
  let nameSince = Date.now();
  let closed = false;
  /** msg_id -> resolver of the send() waiting for its delivery status */
  const pendingStatus = new Map();
  const activeSends = new Set();
  /** msg_id -> who it went to, so a late status can say which message it's about */
  const sentTo = new Map();
  const connections = new Set();
  const outgoing = new Set();
  let receiptWrites = 0;
  const reportError = (err) => {
    try { opts.onError?.(err); } catch { /* diagnostics must not crash peer delivery */ }
  };

  const receipt = (message, status, reason) => {
    const targetPath = socketPathOf(message.from);
    // Claude uses the sender's socket for receipts. Never reflect frames to an arbitrary
    // service: reply only inside the native socket directory, and never to ourselves.
    if (!message.id || !targetPath || path.dirname(targetPath) !== socketDir || targetPath === socketPath || closed || receiptWrites >= MAX_PENDING_SENDS) return;
    const frame = JSON.stringify({ type: 'control', action: 'peer_message_status', orig_msg_id: message.id, status, reason }) + '\n';
    receiptWrites++;
    void writeFrame(targetPath, frame, outgoing).catch(() => {}).finally(() => receiptWrites--);
  };

  const handleLine = (line) => {
    if (closed || !line.trim()) return;
    const parsed = parseFrameLine(line);
    if (parsed?.kind === 'message') {
      try {
        if (!opts.onMessage) throw new Error('No inbox is attached.');
        const accepted = opts.onMessage({ id: randomUUID(), ...parsed.message, ts: Date.now() });
        if (typeof accepted?.then === 'function') {
          // Do not let an accidentally asynchronous callback produce an unhandled rejection.
          Promise.resolve(accepted).catch(() => {});
          throw new Error('Inbox persistence must complete synchronously.');
        }
        receipt(parsed.message, 'delivered', 'accepted by the bridge inbox; host consumption is not confirmed');
      } catch (err) {
        receipt(parsed.message, 'refused', 'the bridge inbox could not accept this message');
        reportError(err);
      }
    } else if (parsed?.kind === 'status') {
      const { origMsgId } = parsed.status;
      // A status without a known correlation ID is not evidence about anything we sent.
      if (!origMsgId || !sentTo.has(origMsgId)) return;
      const waiting = pendingStatus.get(origMsgId);
      if (waiting) {
        pendingStatus.delete(origMsgId);
        waiting(parsed.status);
      }
      else {
        try {
          opts.onStatus?.({ ...parsed.status, to: sentTo.get(origMsgId) });
        } catch (err) {
          reportError(err);
        }
      }
    }
  };

  const server = net.createServer((conn) => {
    if (closed || connections.size >= MAX_CONNECTIONS) {
      conn.destroy();
      return;
    }
    connections.add(conn);
    conn.once('close', () => connections.delete(conn));
    conn.setTimeout(SEND_TIMEOUT_MS, () => conn.destroy());
    let buffer = '';
    let bytes = 0;
    let frames = 0;
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk, 'utf8');
      buffer += chunk;
      if (bytes > MAX_INBOUND_BUFFER) {
        conn.destroy();
        return;
      }
      let newline;
      while (!conn.destroyed && (newline = buffer.indexOf('\n')) !== -1) {
        if (++frames > 64) {
          conn.destroy();
          return;
        }
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    conn.on('end', () => {
      if (!conn.destroyed && frames < 64) handleLine(buffer);
      conn.end();
    });
    conn.on('error', () => {});
  });

  checkDirectory(socketDir, true);
  checkDirectory(registryDir, true);
  if (fs.existsSync(socketPath)) {
    const oldSocket = checkSocket(socketPath);
    if (await isSocketLive(socketPath)) throw new Error(`Another process is already listening on ${socketPath}.`);
    removeOwnedFile(socketPath, oldSocket);
  }
  await listen(server, socketPath);
  fs.chmodSync(socketPath, 0o600);
  const socketStat = fs.lstatSync(socketPath);
  const removeSocket = () => removeOwnedFile(socketPath, socketStat);

  const startedAt = Date.now();
  let registryStat;
  const writeRecord = () => {
    const now = Date.now();
    // No `kind`: Claude Code's resume logic treats interactive/bg entries as open sessions in `cwd`
    writeFileAtomic(
      registryFile,
      JSON.stringify({
        pid,
        cwd,
        startedAt,
        procStart,
        version: `codex-claude-agy-bridge@${opts.version}`,
        peerProtocol: 1,
        peerFeatures: [],
        entrypoint: 'codex-claude-agy-bridge',
        pidDomain,
        messagingSocketPath: socketPath,
        name,
        nameSource: 'user',
        nameSince,
        status: 'idle',
        updatedAt: now,
        statusUpdatedAt: now,
      })
    );
    registryStat = fs.lstatSync(registryFile);
  };

  try {
    writeRecord();
  } catch (err) {
    server.close();
    removeSocket();
    throw new Error(`Could not register in ${registryDir}: ${err.message}`);
  }

  return {
    info: () => ({ name, socketPath, address: from }),

    sessions: sessionsNow,

    /** Re-register under a new name, and optionally a new working folder. */
    rename(newName, newCwd = cwd) {
      if (closed || (newName === name && newCwd === cwd)) return;
      if (newName !== name) nameSince = Date.now();
      name = newName;
      cwd = newCwd;
      writeRecord();
    },

    /**
     * Send `text` to the session `to` names. Resolves to {msgId, target, status, reason?}, where
     * "delivered" always requires an explicit correlated receipt. Silence is "unconfirmed",
     * because a flushed socket write does not establish acceptance or host consumption.
     */
    async send(to, text) {
      if (closed) throw new Error('The bridge is shut down.');
      const target = resolveTarget(to, await sessionsNow());
      if (closed) throw new Error('The bridge is shut down.');
      if (target.socketPath === socketPath) throw new Error('That address is this bridge itself.');
      if (typeof text !== 'string' || !text.trim()) throw new Error('The message is empty.');
      if (activeSends.size >= MAX_PENDING_SENDS) throw new Error('Too many messages are awaiting delivery receipts.');
      const msgId = randomUUID();
      const frame = encodeFrame(from, name, text, msgId);
      if (Buffer.byteLength(frame, 'utf8') > 1024 * 1024) throw new Error('The encoded message exceeds the 1 MiB limit.');
      activeSends.add(msgId);
      const status = new Promise((resolve) => pendingStatus.set(msgId, resolve));
      sentTo.set(msgId, target.name ?? target.address);
      // Never evict a message with an active waiter, even when sends overlap.
      for (const id of sentTo.keys()) {
        if (sentTo.size <= 400) break;
        if (!activeSends.has(id)) sentTo.delete(id);
      }
      let statusTimer;
      let transportError;
      try {
        try {
          await writeFrame(target.socketPath, frame, outgoing);
        } catch (err) {
          if (!err.deliveryUncertain) throw err;
          transportError = err;
        }
        // A correlated receipt remains authoritative even if this write's socket reset.
        // Preserve sentTo after uncertainty so a later receipt still becomes a notice.
        const reported = await Promise.race([status, new Promise((r) => { statusTimer = setTimeout(r, statusWaitMs, null); })]);
        return {
          msgId,
          target,
          status: reported?.status ?? 'unconfirmed',
          reason: reported?.reason ?? (reported ? undefined : transportError
            ? `${transportError.message}; delivery may have occurred but no receipt arrived; do not automatically resend`
            : 'written to the socket, but no delivery receipt arrived; do not automatically resend'),
        };
      } catch (err) {
        sentTo.delete(msgId);
        throw err;
      } finally {
        clearTimeout(statusTimer);
        pendingStatus.delete(msgId);
        activeSends.delete(msgId);
      }
    },

    /** Remove the socket and registry entry. Synchronous so it can run on exit; safe to repeat. */
    close() {
      if (closed) return;
      closed = true;
      for (const resolve of pendingStatus.values()) resolve({ status: 'unconfirmed', reason: 'bridge shut down before receipt was confirmed' });
      for (const conn of connections) conn.destroy();
      for (const conn of outgoing) conn.destroy();
      server.close();
      removeSocket();
      removeOwnedFile(registryFile, registryStat);
    },
  };
}
