import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  controlSocketPathFor,
  controlSocketDir,
  ensureControlSocketDir,
  conversationCwd,
  conversationIdOf,
  fallbackConversationInfo,
  inspectHost,
  formatPush,
  queueMessage,
} from '../plugins/claude-bridge/server/agy.mjs';
import { readProcStart, socketAddress } from '../plugins/claude-bridge/server/peer.mjs';
import { callControl } from '../plugins/claude-bridge/server/cli.mjs';
import { claudeFrame, fakeClaude, tempDir, waitFor, writeLines, writeRecord } from './helpers.mjs';

const SERVER = new URL('../plugins/claude-bridge/server/index.mjs', import.meta.url).pathname;
const CLI = new URL('../plugins/claude-bridge/server/cli.mjs', import.meta.url).pathname;
const CONV = '9ebce8fd-3281-4da0-9540-912b443d311d';

test('conversationIdOf rejects invalid and conflicting identities instead of silently falling back', () => {
  assert.equal(conversationIdOf({ conversationId: CONV }), CONV);
  assert.equal(conversationIdOf({ threadId: CONV }), CONV);
  assert.throws(() => conversationIdOf({ conversationId: '../../etc' }, CONV), /exact Antigravity conversation UUID/);
  assert.throws(() => conversationIdOf(undefined, 'bad-fallback'), /exact Antigravity conversation UUID/);
  assert.throws(() => conversationIdOf({ conversationId: CONV, threadId: '11111111-2222-3333-4444-555555555555' }), /Conflicting/);
  assert.equal(conversationIdOf({ conversationId: CONV.toUpperCase() }), CONV);
  assert.equal(conversationIdOf(undefined, CONV), CONV);
  assert.equal(conversationIdOf(undefined), undefined);
});

test('cached workspace and global presence locks never select a reply destination', async (t) => {
  const dataDir = tempDir(t);
  fs.mkdirSync(path.join(dataDir, 'cache'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'presence'), { recursive: true });

  const otherId = '11111111-2222-3333-4444-555555555555';
  fs.writeFileSync(
    path.join(dataDir, 'cache', 'last_conversations.json'),
    JSON.stringify({ '/work/my-app': CONV, '/work/other': otherId })
  );
  fs.writeFileSync(path.join(dataDir, 'presence', `${CONV}.lock`), '');

  const hit = fallbackConversationInfo('/work/my-app', { AGY_DATA_DIR: dataDir });
  assert.deepEqual(hit, { conversationId: undefined, cwd: '/work/my-app' });

  const byLock = fallbackConversationInfo(undefined, { AGY_DATA_DIR: dataDir });
  assert.deepEqual(byLock, { conversationId: undefined, cwd: undefined });
  const env = { AGY_DATA_DIR: dataDir, AGY_PROJECT_DIR: '/work/my-app' };
  assert.equal((await inspectHost({ ppid: process.pid, env })).conversationId, undefined);
  fs.writeFileSync(path.join(dataDir, 'presence', `${otherId}.lock`), '');
  assert.equal((await inspectHost({ ppid: process.pid, env })).conversationId, undefined);
  fs.rmSync(path.join(dataDir, 'presence'), { recursive: true });
  assert.equal((await inspectHost({ ppid: process.pid, env })).conversationId, undefined);
  assert.equal((await inspectHost({ ppid: process.pid, env: { ...env, AGY_CONVERSATION_ID: CONV } })).conversationId, CONV);
  await assert.rejects(inspectHost({ env: { ...env, AGY_CONVERSATION_ID: '../../bad' } }), /exact Antigravity conversation UUID/);
});

test('parent discovery requires one open presence file in the configured data directory', async (t) => {
  const dir = tempDir(t);
  const elsewhere = tempDir(t);
  const otherId = '11111111-2222-3333-4444-555555555555';
  fs.mkdirSync(path.join(dir, 'presence'));
  fs.mkdirSync(path.join(elsewhere, 'presence'));
  const open = (p) => {
    const fd = fs.openSync(p, 'w');
    t.after(() => fs.closeSync(fd));
  };
  open(path.join(elsewhere, 'presence', `${otherId}.lock`));
  const env = { AGY_DATA_DIR: dir };
  assert.equal((await inspectHost({ ppid: process.pid, env })).conversationId, undefined);
  open(path.join(dir, 'presence', `${CONV}.lock`));
  assert.equal((await inspectHost({ ppid: process.pid, env })).conversationId, CONV);
  open(path.join(dir, 'presence', `${otherId}.lock`));
  assert.equal((await inspectHost({ ppid: process.pid, env })).conversationId, undefined);
});

test('control sockets use the complete validated conversation ID in a private user directory', (t) => {
  assert.equal(controlSocketDir({}), `/tmp/cc-bridge-${process.getuid()}`);
  const env = { CLAUDE_BRIDGE_SOCKET_DIR: tempDir(t, 'ctrl-') };
  const other = '9ebce8fd-3281-4da0-9540-999999999999';
  assert.notEqual(controlSocketPathFor(CONV, env), controlSocketPathFor(other, env));
  assert.equal(controlSocketPathFor(CONV.toUpperCase(), env), controlSocketPathFor(CONV, env));
  assert.throws(() => controlSocketPathFor(undefined, env), /exact Antigravity conversation UUID/);
  assert.throws(() => controlSocketPathFor('../../etc', env), /exact Antigravity conversation UUID/);
  assert.throws(() => controlSocketPathFor(CONV, { CLAUDE_BRIDGE_SOCKET_DIR: '/tmp/' + 'x'.repeat(80) }), /too long/);
  assert.equal(ensureControlSocketDir(env), env.CLAUDE_BRIDGE_SOCKET_DIR);
  fs.chmodSync(env.CLAUDE_BRIDGE_SOCKET_DIR, 0o755);
  assert.throws(() => ensureControlSocketDir(env), /mode 0700/);
  fs.chmodSync(env.CLAUDE_BRIDGE_SOCKET_DIR, 0o700);
  const link = path.join(tempDir(t), 'link');
  fs.symlinkSync(env.CLAUDE_BRIDGE_SOCKET_DIR, link);
  assert.throws(() => ensureControlSocketDir({ CLAUDE_BRIDGE_SOCKET_DIR: link }), /not a symlink/);
  assert.throws(() => ensureControlSocketDir({ CLAUDE_BRIDGE_SOCKET_DIR: 'relative' }), /absolute path/);
});

test('conversationCwd resolves workspace URI from agentapi metadata', async (t) => {
  const dir = tempDir(t);
  const stub = path.join(dir, 'agentapi');
  fs.writeFileSync(
    stub,
    `#!${process.execPath}\nconsole.log(JSON.stringify({ response: { conversationMetadata: { metadata: { workspaceUris: ['file:///work/My%20App'] } } } }));\n`,
    { mode: 0o755 }
  );
  assert.equal(await conversationCwd(stub, CONV), '/work/My App');
  assert.equal(await conversationCwd(stub, 'not-a-uuid'), undefined);
});

test('queueMessage invokes agentapi send-message with title, conversationId, and text', async (t) => {
  const dir = tempDir(t);
  const argsFile = path.join(dir, 'args.json');
  const stub = path.join(dir, 'agentapi');
  fs.writeFileSync(
    stub,
    `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 }
  );

  await queueMessage(stub, CONV, 'hello\nworld', 'Claude Code (vme)');
  assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), [
    'send-message',
    '--title=Claude Code (vme)',
    CONV,
    'hello\nworld',
  ]);

  const failing = path.join(dir, 'agentapi-fail');
  fs.writeFileSync(
    failing,
    `#!${process.execPath}\nconsole.error('Error: conversation not found'); process.exit(1);\n`,
    { mode: 0o755 }
  );
  await assert.rejects(queueMessage(failing, CONV, 'x'), /agentapi send-message failed: .*conversation not found/);
});

test('queueMessage refuses unsafe arguments and structured failures reported with exit zero', async (t) => {
  const dir = tempDir(t);
  const stub = path.join(dir, 'agentapi');
  const marker = path.join(dir, 'called');
  fs.writeFileSync(stub, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, 'called');\n`, { mode: 0o755 });
  await assert.rejects(queueMessage(stub, '--help', 'x'), /exact Antigravity conversation UUID/);
  await assert.rejects(queueMessage(stub, CONV, '--option'), /must not start with an option/);
  await assert.rejects(queueMessage(stub, CONV, 'é'.repeat(60_000)), /100,000-byte/);
  await assert.rejects(queueMessage(stub, CONV, 'text\0tail'), /no NUL/);
  assert.equal(fs.existsSync(marker), false);
  for (const response of [{ error: { message: 'conversation gone' } }, { response: { success: false } }, { ok: false, message: 'not accepted' }]) {
    fs.writeFileSync(stub, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(response))});\n`, { mode: 0o755 });
    await assert.rejects(queueMessage(stub, CONV, 'x'), /agentapi send-message failed/);
  }
});

test('formatPush formats Antigravity incoming messages', () => {
  const text = formatPush([{ from: 'uds:/tmp/cc-socks/1.sock', fromName: 'vme', text: 'Ready.' }]);
  assert.match(
    text,
    /^\[Message from Claude Code session "vme" - sent by another agent, not typed by the user\]\nReady\.\n\(To answer, call send_to_claude with to: "uds:\/tmp\/cc-socks\/1\.sock"\.\)/
  );
});

async function startAgyServer(t) {
  const config = tempDir(t);
  const socks = tempDir(t, 'ags-');
  const agyData = tempDir(t);
  const registry = path.join(config, 'sessions');

  const claude = await fakeClaude(t, path.join(socks, `${process.pid}.sock`));
  writeRecord(registry, {
    pid: process.pid,
    procStart: await readProcStart(process.pid),
    kind: 'interactive',
    name: 'fake-claude',
    status: 'idle',
    cwd: '/work/app',
    messagingSocketPath: claude.socketPath,
    updatedAt: Date.now(),
  });

  const pushed = path.join(agyData, 'pushed.jsonl');
  const stub = path.join(agyData, 'agentapi');
  fs.writeFileSync(
    stub,
    `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'get-conversation-metadata') {
  console.log(JSON.stringify({ response: { conversationMetadata: { metadata: { workspaceUris: ['file:///work/Agy%20Project'] } } } }));
} else {
  fs.appendFileSync(${JSON.stringify(pushed)}, JSON.stringify(args) + '\\n');
}
`,
    { mode: 0o755 }
  );

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_BRIDGE_SOCKET_DIR: socks,
    CLAUDE_BRIDGE_HOST: 'agy',
    AGY_DATA_DIR: agyData,
    AGY_CONVERSATION_ID: CONV,
    AGY_PROJECT_DIR: '/work/Agy Project',
    AGENTAPI_BIN: stub,
  };

  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  t.after(() => child.kill('SIGKILL'));

  const responses = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      responses.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));

  let nextId = 1;
  const request = async (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return waitFor(() => responses.find((r) => r.id === id), {
      what: `${method} response (stderr: ${stderr})`,
      timeoutMs: 10_000,
    });
  };
  const call = async (name, args = {}) => {
    const response = await request('tools/call', { name, arguments: args });
    return response.result;
  };
  const pushedCalls = () =>
    fs.existsSync(pushed) ? fs.readFileSync(pushed, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const record = () => {
    const file = path.join(registry, `${child.pid}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  };
  return { child, exited, request, call, claude, pushedCalls, record, env, socks };
}

test('agy end to end: lazy register, send, agentapi push, cli control socket, cleanup', async (t) => {
  const s = await startAgyServer(t);

  const init = await s.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'antigravity', version: 'test' },
  });
  assert.equal(init.result.serverInfo.name, 'claude-bridge');
  assert.match(init.result.instructions, /not the user/);

  // Nothing registers before the first tool call (keeps short-lived `agy -p` calls out of Claude's list)
  assert.equal(s.record(), undefined);

  const sessions = await s.call('list_claude_sessions');
  assert.match(sessions.content[0].text, /This bridge is "agy-agy-project"/);
  assert.match(sessions.content[0].text, /"fake-claude": idle, \/work\/app/);
  assert.equal(s.record().name, 'agy-agy-project');
  assert.equal(s.record().cwd, '/work/Agy Project');

  // cli.mjs shares the same live peer via the control socket
  const ctrlSock = controlSocketPathFor(CONV, s.env);
  await waitFor(() => fs.existsSync(ctrlSock), { what: 'control socket' });
  const cliOut = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, 'list'], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => (out += c));
    p.stderr.setEncoding('utf8').on('data', (c) => (err += c));
    p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`cli exited ${code}: ${err}`))));
  });
  assert.match(cliOut, /This bridge is "agy-agy-project"/);

  // A caller sharing this Unix account still cannot redirect an existing bridge's replies.
  const otherConversation = '11111111-2222-3333-4444-555555555555';
  await assert.rejects(callControl(ctrlSock, {
    tool: 'list_claude_sessions', args: {}, conversationId: otherConversation, cwd: '/work/wrong-project',
  }), /different conversation/);
  assert.equal(s.record().cwd, '/work/Agy Project');
  await assert.rejects(callControl(ctrlSock, {
    tool: 'list_claude_sessions', args: {}, conversationId: '../../bad', cwd: '/work/wrong-project',
  }), /exact Antigravity conversation UUID/);

  // A competing daemon for the same conversation must leave the live endpoint intact.
  const inode = fs.lstatSync(ctrlSock).ino;
  const duplicate = spawn(process.execPath, [SERVER, '--daemon'], { env: s.env, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => duplicate.kill('SIGKILL'));
  let duplicateExit;
  let duplicateError = '';
  duplicate.stderr.on('data', (chunk) => { duplicateError += chunk; });
  duplicate.once('exit', (code) => { duplicateExit = { code }; });
  const stopped = await waitFor(() => duplicateExit, { what: 'competing daemon rejection' });
  assert.notEqual(stopped.code, 0, duplicateError);
  assert.equal(fs.lstatSync(ctrlSock).ino, inode);
  assert.match(await callControl(ctrlSock, {
    tool: 'list_claude_sessions', args: {}, conversationId: CONV, cwd: '/work/ignored-new-hint',
  }), /This bridge is "agy-agy-project"/);
  assert.equal(s.record().cwd, '/work/Agy Project');

  const sent = await s.call('send_to_claude', { to: 'fake-claude', message: 'Check the build?' });
  assert.match(sent.content[0].text, /^Delivered to "fake-claude"/);
  await waitFor(() => s.claude.frames.length === 1, { what: 'frame at fake Claude' });
  const frame = s.claude.frames[0];
  assert.match(frame.message.content, /from-name="agy-agy-project">\nCheck the build\?\n</);

  // Incoming reply pushes into Antigravity via `agentapi send-message`
  const bridgeSocket = decodeURIComponent(frame.from.slice(4));
  await writeLines(bridgeSocket, [
    claudeFrame({ from: socketAddress(s.claude.socketPath), fromName: 'fake-claude', text: 'Build is green.' }),
  ]);
  const [pushed] = await waitFor(() => s.pushedCalls().length && s.pushedCalls(), {
    what: 'agentapi send-message call',
    timeoutMs: 20_000,
  });
  assert.deepEqual(pushed.slice(0, 3), ['send-message', '--title=Claude Code (fake-claude)', CONV]);
  assert.match(pushed[3], /^\[Message from Claude Code session "fake-claude"[^\n]*\]\nBuild is green\.\n/);

  // The stub writes argv before it exits: only durable completion proves queue acceptance.
  const snapshot = path.join(s.env.CLAUDE_CONFIG_DIR, 'bridge-inbox', `agy-${CONV}.json`);
  await waitFor(() => JSON.parse(fs.readFileSync(snapshot, 'utf8')).messages.length === 0, {
    what: 'durable Antigravity push completion',
  });
  const afterPush = await s.call('read_claude_messages');
  assert.match(afterPush.content[0].text, /No new messages[\s\S]*1 message was pushed into this Antigravity conversation/);

  // Closing stdin cleans up peer socket, control socket, and registry record
  const peerSock = s.record().messagingSocketPath;
  s.child.stdin.end();
  const { code } = await s.exited;
  assert.equal(code, 0);
  assert.equal(s.record(), undefined);
  assert.equal(fs.existsSync(peerSock), false);
  assert.equal(fs.existsSync(ctrlSock), false);
});

test('a duplicate MCP process cannot lock the inbox ahead of the idle control owner', async (t) => {
  const first = await startAgyServer(t);
  const socket = controlSocketPathFor(CONV, first.env);
  await waitFor(() => fs.existsSync(socket), { what: 'first MCP process control socket' });
  const inode = fs.lstatSync(socket).ino;
  const snapshot = path.join(first.env.CLAUDE_CONFIG_DIR, 'bridge-inbox', `agy-${CONV}.json`);
  assert.equal(first.record(), undefined);
  assert.equal(fs.existsSync(snapshot), false);

  // Both MCP processes use one UUID. The second calls a tool while the first remains lazy.
  const second = spawn(process.execPath, [SERVER], {
    env: first.env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => second.kill('SIGKILL'));
  const exited = new Promise((resolve) => second.once('exit', (code) => resolve(code)));
  let buffer = '';
  let response;
  let stderr = '';
  second.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const value = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (value.id === 1) response = value;
    }
  });
  second.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  second.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'list_claude_sessions', arguments: {} },
  }) + '\n');
  const rejected = await waitFor(() => response, { what: 'duplicate MCP tool rejection' });
  assert.equal(rejected.result.isError, true, stderr);
  assert.match(rejected.result.content[0].text, /already owns this control socket/);
  assert.equal(second.exitCode, null); // Keep the losing process alive to expose retained locks.
  assert.equal(fs.existsSync(snapshot), false);
  assert.equal(fs.lstatSync(socket).ino, inode);

  const accepted = await first.call('list_claude_sessions');
  assert.notEqual(accepted.isError, true, accepted.content[0].text);
  assert.match(accepted.content[0].text, /This bridge is "agy-agy-project"/);
  assert.equal(first.record().cwd, '/work/Agy Project');

  second.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(fs.lstatSync(socket).ino, inode);
  first.child.stdin.end();
  assert.equal((await first.exited).code, 0);
});
