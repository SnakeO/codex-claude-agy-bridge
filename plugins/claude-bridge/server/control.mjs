/** One-request Unix control transport. The caller supplies an exact session-bound handler. */
import fs from 'node:fs';
import net from 'node:net';
import { acquireLocalOwnership } from './inbox-store.mjs';

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function socketStat(socketPath) {
  const stat = fs.lstatSync(socketPath);
  if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error(`Refusing an unowned or non-socket control path: ${socketPath}`);
  }
  return stat;
}

async function removeStaleSocket(socketPath) {
  let original;
  try {
    original = socketStat(socketPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const stale = await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const finish = (fn, value) => { socket.destroy(); fn(value); };
    socket.once('connect', () => finish(resolve, false));
    socket.once('error', (err) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') finish(resolve, true);
      else finish(reject, err);
    });
    socket.setTimeout(500, () => finish(resolve, false));
  });
  if (!stale) throw new Error(`A bridge already owns this control socket: ${socketPath}`);
  try {
    if (!sameFile(original, socketStat(socketPath))) throw new Error('Control socket changed during startup; retry.');
    fs.unlinkSync(socketPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

export async function createControlServer({ socketPath, handler, maxRequestBytes = 1024 * 1024 }) {
  // Ownership spans stale-path inspection, binding, and cleanup. An inode check
  // followed by unlink alone cannot serialize concurrent stale-socket recovery.
  let release;
  try {
    release = acquireLocalOwnership(socketPath, { label: 'Control socket' });
  } catch (err) {
    if (err.code === 'LOCAL_OWNER_ACTIVE') {
      throw new Error(`A bridge already owns this control socket: ${socketPath}`, { cause: err });
    }
    throw err;
  }
  const connections = new Set();
  let owned;
  let closed = false;
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    if (connections.size >= 64) return conn.destroy();
    connections.add(conn);
    const controller = new AbortController();
    let buffer = '';
    let bytes = 0;
    let handled = false;
    const deadline = setTimeout(() => conn.destroy(), 900_000);
    deadline.unref();
    conn.setTimeout(5000, () => conn.destroy());
    conn.setEncoding('utf8');
    conn.on('error', () => {});
    conn.once('close', () => {
      clearTimeout(deadline);
      controller.abort();
      connections.delete(conn);
    });
    // The CLI keeps its write side open until the response. FIN means the caller
    // has gone away, so abort a waiting read before it can consume a later message.
    conn.on('end', () => conn.destroy());
    conn.on('data', (chunk) => {
      if (handled) return; // Exactly one operation per connection, including pipelined input.
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxRequestBytes) return conn.destroy();
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      handled = true;
      conn.setTimeout(0);
      const line = buffer.slice(0, newline);
      const trailing = buffer.slice(newline + 1).trim();
      buffer = '';
      (async () => {
        let response;
        try {
          if (trailing) throw new Error('Only one request is allowed per control connection.');
          const req = JSON.parse(line);
          if (!req || Array.isArray(req) || typeof req !== 'object') throw new Error('Invalid control request.');
          const text = await handler(req, controller.signal);
          response = { ok: true, text };
        } catch (err) {
          response = { ok: false, error: err?.message ?? String(err) };
        }
        if (!conn.destroyed) conn.end(JSON.stringify(response) + '\n');
      })();
    });
  });

  const cleanupPath = () => {
    if (!owned) return;
    try {
      if (sameFile(owned, fs.lstatSync(socketPath))) fs.unlinkSync(socketPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    owned = undefined;
  };
  try {
    await removeStaleSocket(socketPath);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    owned = socketStat(socketPath);
    fs.chmodSync(socketPath, 0o600);
  } catch (err) {
    try {
      server.close();
      cleanupPath();
    } finally {
      release();
    }
    throw err;
  }
  return {
    close() {
      if (closed) return;
      closed = true;
      try {
        for (const conn of connections) conn.destroy();
        server.close();
        cleanupPath();
      } finally {
        // Keep ownership until all operations that can unlink the endpoint finish.
        release();
      }
    },
  };
}
