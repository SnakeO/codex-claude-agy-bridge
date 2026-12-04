#!/usr/bin/env node
/** CLI for one exactly identified Antigravity conversation's local bridge. */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { controlSocketPathFor, ensureControlSocketDir, inspectHost, validateConversationId } from './agy.mjs';

const INDEX_MJS = fileURLToPath(new URL('./index.mjs', import.meta.url));
// The durable inbox is capped at 16 MiB; allow formatting and the JSON response envelope.
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const USAGE = 'Use: list [--peers] | send <to> <message> | read [--wait <seconds>] | rename <name>';

function probeSocket(socketPath) {
  try {
    const stat = fs.lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      throw new Error(`Control path must be this user's private Unix socket: ${socketPath}`);
    }
  } catch (err) {
    if (err.code === 'ENOENT') return Promise.resolve(false);
    throw err;
  }
  return new Promise((resolve) => {
    const conn = net.createConnection(socketPath);
    const done = (ok) => {
      conn.destroy();
      resolve(ok);
    };
    conn.once('connect', () => done(true));
    conn.once('error', () => done(false));
    conn.setTimeout(300, () => done(false));
  });
}

async function ensureDaemon(conversationId, cwd) {
  const id = validateConversationId(conversationId);
  const dir = ensureControlSocketDir();
  const ctrlPath = controlSocketPathFor(id);
  if (await probeSocket(ctrlPath)) return ctrlPath;

  const logFile = path.join(dir, `agy-${id}.log`);
  const out = fs.openSync(logFile, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  let child;
  try {
    const stat = fs.fstatSync(out);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      throw new Error('Daemon log must be a private regular file owned by this user.');
    }
    child = spawn(process.execPath, [INDEX_MJS, '--daemon'], {
      detached: true,
      stdio: ['ignore', out, out],
      env: {
        ...process.env,
        CLAUDE_BRIDGE_HOST: 'agy',
        AGY_CONVERSATION_ID: id,
        ...(cwd && { AGY_PROJECT_DIR: cwd }),
      },
    });
  } finally {
    fs.closeSync(out);
  }
  let spawnError;
  child.once('error', (err) => { spawnError = err; });
  child.unref();

  for (let i = 0; i < 40; i++) {
    if (spawnError) throw new Error(`Could not start claude-bridge daemon: ${spawnError.message}`);
    await new Promise((r) => setTimeout(r, 100));
    if (await probeSocket(ctrlPath)) return ctrlPath;
  }
  throw new Error(`Timed out starting claude-bridge daemon (see ${logFile})`);
}

/** One bounded request/response. The deadline includes a requested blocking read. */
export function callControl(ctrlPath, payload, { timeoutMs = Math.max(35_000, (payload.args?.wait_seconds ?? 0) * 1000 + 5000), maxResponseBytes = MAX_RESPONSE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(ctrlPath);
    let buf = '';
    let bytes = 0;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Timed out waiting for bridge daemon; a send may already have been accepted.')), timeoutMs);
    conn.setEncoding('utf8');
    conn.once('connect', () => conn.write(JSON.stringify(payload) + '\n'));
    conn.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxResponseBytes) return finish(new Error('Bridge daemon response exceeded the size limit.'));
      buf += chunk;
      if (!buf.includes('\n')) return;
      try {
        const res = JSON.parse(buf.trim());
        if (res?.ok === true && typeof res.text === 'string') finish(null, res.text);
        else if (res?.ok === false && typeof res.error === 'string') finish(new Error(res.error));
        else finish(new Error('Invalid response from bridge daemon.'));
      } catch {
        finish(new Error('Invalid response from bridge daemon.'));
      }
    });
    conn.once('end', () => finish(new Error('Bridge daemon closed without a complete response.')));
    conn.once('error', (err) => finish(err));
    conn.once('close', () => finish(new Error('Bridge daemon connection closed before its response.')));
  });
}

/** Validate before discovering a host or starting a process. */
export function parseCommand(argv) {
  const [cmd = 'list', ...rest] = argv;
  switch (cmd) {
    case 'list':
    case 'list_claude_sessions':
      if (rest.some((arg) => arg !== '--peers' && arg !== '-p')) throw new Error(USAGE);
      return { tool: 'list_claude_sessions', args: { include_peers: rest.length > 0 } };
    case 'send':
    case 'send_to_claude': {
      const [to, ...parts] = rest;
      if (!to?.trim() || !parts.join(' ').trim()) throw new Error('Usage: cli.mjs send <to> <message>');
      const message = parts.join(' ');
      if (message.includes('\0') || message.length > 100_000) throw new Error('message is invalid or exceeds 100,000 characters.');
      return { tool: 'send_to_claude', args: { to, message } };
    }
    case 'read':
    case 'read_claude_messages': {
      const value = rest[0] === '--wait' && rest.length === 2 ? rest[1] : rest.length <= 1 ? rest[0] ?? '0' : undefined;
      const wait = value === undefined || !value.trim() ? NaN : Number(value);
      if (!Number.isFinite(wait) || wait < 0 || wait > 840) throw new Error('read --wait must be a number from 0 to 840 seconds.');
      return { tool: 'read_claude_messages', args: { wait_seconds: wait } };
    }
    case 'rename':
    case 'set_bridge_name': {
      const [name] = rest;
      if (rest.length !== 1 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 48) {
        throw new Error('Usage: cli.mjs rename <name> (1–48 lowercase letters, digits and single dashes)');
      }
      return { tool: 'set_bridge_name', args: { name } };
    }
    default:
      throw new Error(`Unknown command "${cmd}". ${USAGE}`);
  }
}

async function main() {
  const command = parseCommand(process.argv.slice(2));
  const host = await inspectHost();
  const conversationId = validateConversationId(host.conversationId);
  const cwd = process.env.AGY_PROJECT_DIR || host.projectDir || process.cwd();
  const ctrlPath = await ensureDaemon(conversationId, cwd);
  console.log(await callControl(ctrlPath, { ...command, conversationId, cwd }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  });
}
