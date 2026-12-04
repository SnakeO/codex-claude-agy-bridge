/** Private, atomically replaced inbox snapshots. Only local filesystems are supported. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const OWNER_RE = /^(\d+)-([0-9a-f]{32})-([0-9a-f-]{36})\.lock$/;
const uid = () => process.getuid?.();

function privateDirectory(dir, label = 'Inbox') {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || (uid() !== undefined && s.uid !== uid()) || (s.mode & 0o077)) {
    throw new Error(`${label} directory must be an owned, private directory (0700): ${dir}`);
  }
}

function checkedFile(file, maxBytes, label = 'Inbox') {
  // NONBLOCK prevents a malformed FIFO/device at this path from hanging startup
  // before fstat can reject it. NOFOLLOW rejects a symlink at the final component.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || (uid() !== undefined && s.uid !== uid()) || (s.mode & 0o077)) {
      throw new Error(`${label} file must be an owned, private regular file (0600): ${file}`);
    }
    if (s.size > maxBytes) throw new Error(`${label} file exceeds its ${maxBytes}-byte limit: ${file}`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function processStart(pid) {
  if (process.platform === 'linux') {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (!start || !/^\d+$/.test(start)) throw new Error(`Cannot establish process ${pid}'s identity`);
    return start;
  }
  if (process.platform === 'darwin') {
    const start = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    if (!start) throw new Error(`Cannot establish process ${pid}'s identity`);
    return start;
  }
  throw new Error(`Local ownership locking is unsupported on ${process.platform}`);
}

const startHash = (start) => createHash('sha256').update(start).digest('hex').slice(0, 32);

function ownerAlive(pid, expectedHash, label) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw new Error(`Cannot verify ${label.toLowerCase()} owner ${pid}: ${err.message}`);
  }
  try {
    return startHash(processStart(pid)) === expectedHash;
  } catch (err) {
    // A process may have exited after kill(pid, 0). Anything uncertain fails closed.
    try { process.kill(pid, 0); } catch (check) { if (check.code === 'ESRCH') return false; }
    throw new Error(`Cannot verify ${label.toLowerCase()} owner ${pid}: ${err.message}`);
  }
}

/**
 * Every contender publishes its unique owner BEFORE checking other owners. Therefore
 * simultaneous contenders may both refuse, but cannot both acquire the same resource on
 * a local filesystem. Stale owners have unique names; removing them cannot unlink a
 * replacement owner's lock, unlike unlink-and-recreate of a shared lock filename.
 */
export function acquireLocalOwnership(file, { label = 'Inbox' } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error(`${label} path must be absolute`);
  const dir = `${file}.locks`;
  privateDirectory(dir, label);
  const own = `${process.pid}-${startHash(processStart(process.pid))}-${randomUUID()}.lock`;
  const ownerFile = path.join(dir, own);
  fs.writeFileSync(ownerFile, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === own) continue;
      const match = OWNER_RE.exec(name);
      if (!match) throw new Error(`Unrecognized ${label.toLowerCase()} lock: ${path.join(dir, name)}`);
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`Invalid ${label.toLowerCase()} lock owner: ${name}`);
      const candidate = path.join(dir, name);
      try {
        checkedFile(candidate, 1024, label);
      } catch (err) {
        if (err.code === 'ENOENT') continue; // another contender closed/pruned it
        throw err;
      }
      if (ownerAlive(pid, match[2], label)) {
        const error = new Error(`${label} is already open by process ${pid}: ${file}`);
        error.code = 'LOCAL_OWNER_ACTIVE';
        throw error;
      }
      try { fs.unlinkSync(candidate); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    return () => fs.rmSync(ownerFile, { force: true });
  } catch (err) {
    fs.rmSync(ownerFile, { force: true });
    throw err;
  }
}

/** Opens a single-writer snapshot; caller must close even if snapshot validation fails. */
export function openInboxStore(file, { maxBytes }) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Inbox path must be absolute');
  const dir = path.dirname(file);
  privateDirectory(dir);
  const release = acquireLocalOwnership(file);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    release();
  };
  try {
    let initial;
    try {
      initial = checkedFile(file, maxBytes);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return {
      initial,
      save(value) {
        if (closed) throw new Error('Inbox store is closed');
        const json = JSON.stringify(value) + '\n';
        if (Buffer.byteLength(json) > maxBytes) throw new Error(`Inbox exceeds its ${maxBytes}-byte limit`);
        // Revalidate an existing destination so a symlink/hardlink is never followed.
        try { checkedFile(file, maxBytes); } catch (err) { if (err.code !== 'ENOENT') throw err; }
        const temp = `${file}.${randomUUID()}.tmp`;
        let fd;
        try {
          fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
          fs.writeFileSync(fd, json);
          fs.fsyncSync(fd);
          fs.closeSync(fd);
          fd = undefined;
          fs.renameSync(temp, file);
          const dirfd = fs.openSync(dir, fs.constants.O_RDONLY | NOFOLLOW);
          try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
          fs.rmSync(temp, { force: true });
        }
      },
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}
