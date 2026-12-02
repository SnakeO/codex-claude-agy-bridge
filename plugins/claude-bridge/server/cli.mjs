#!/usr/bin/env node
/**
 * CLI client and auto-daemon launcher for Antigravity's claude-bridge.
 * Shares the live bridge peer and inbox via its local control socket (starting a background
 * `--daemon` instance if none is running yet) and runs `list`, `send`, `read`, or `rename`.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { controlSocketPathFor, inspectHost } from './agy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_MJS = path.join(__dirname, 'index.mjs');

function probeSocket(socketPath) {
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
  const convKey = conversationId || 'default';
  const ctrlPath = controlSocketPathFor(conversationId, process.env);
  if (fs.existsSync(ctrlPath) && (await probeSocket(ctrlPath))) {
    return ctrlPath;
  }

  const logFile = path.join(os.tmpdir(), `agy-claude-bridge-${convKey}.log`);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [INDEX_MJS, '--daemon'], {
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...process.env,
      CLAUDE_BRIDGE_HOST: 'agy',
      ...(conversationId && { AGY_CONVERSATION_ID: conversationId }),
      ...(cwd && { AGY_PROJECT_DIR: cwd }),
    },
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (fs.existsSync(ctrlPath) && (await probeSocket(ctrlPath))) {
      return ctrlPath;
    }
  }
  throw new Error(`Timed out starting claude-bridge daemon (see ${logFile})`);
}

function callControl(ctrlPath, payload) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(ctrlPath);
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('connect', () => {
      conn.write(JSON.stringify(payload) + '\n');
    });
    conn.on('data', (chunk) => {
      buf += chunk;
    });
    conn.on('end', () => {
      try {
        const res = JSON.parse(buf.trim());
        if (res.ok) resolve(res.text);
        else reject(new Error(res.error || 'Unknown error'));
      } catch {
        reject(new Error(`Invalid response from bridge daemon: ${buf}`));
      }
    });
    conn.on('error', reject);
  });
}

async function main() {
  const [cmd = 'list', ...rest] = process.argv.slice(2);
  const host = await inspectHost();
  const conversationId = process.env.AGY_CONVERSATION_ID || host.conversationId;
  const cwd = process.env.AGY_PROJECT_DIR || host.projectDir || process.cwd();
  const ctrlPath = await ensureDaemon(conversationId, cwd);

  let tool;
  let args = {};

  switch (cmd) {
    case 'list':
    case 'list_claude_sessions':
      tool = 'list_claude_sessions';
      args = { include_peers: rest.includes('--peers') || rest.includes('-p') };
      break;
    case 'send':
    case 'send_to_claude': {
      const [to, ...msgParts] = rest;
      if (!to || msgParts.length === 0) {
        throw new Error('Usage: cli.mjs send <to> <message>');
      }
      tool = 'send_to_claude';
      args = { to, message: msgParts.join(' ') };
      break;
    }
    case 'read':
    case 'read_claude_messages': {
      const waitIdx = rest.indexOf('--wait');
      const waitSeconds = waitIdx !== -1 ? Number(rest[waitIdx + 1]) : Number(rest[0]) || 0;
      tool = 'read_claude_messages';
      args = { wait_seconds: waitSeconds };
      break;
    }
    case 'rename':
    case 'set_bridge_name': {
      const [name] = rest;
      if (!name) throw new Error('Usage: cli.mjs rename <new-name>');
      tool = 'set_bridge_name';
      args = { name };
      break;
    }
    default:
      throw new Error(`Unknown command "${cmd}". Use: list [--peers] | send <to> <message> | read [--wait <sec>] | rename <name>`);
  }

  const output = await callControl(ctrlPath, { tool, args, conversationId, cwd });
  console.log(output);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
