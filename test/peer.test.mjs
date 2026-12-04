import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createPeer,
  encodeFrame,
  listSessions,
  parseFrameLine,
  parseStatStartTime,
  parseWrapper,
  readRecords,
  resolveTarget,
  slugify,
  socketAddress,
  socketDirFor,
  socketPathOf,
  uniqueName,
  wrapContent,
} from '../plugins/claude-bridge/server/peer.mjs';
import { claudeFrame, deadPid, fakeClaude, tempDir, waitFor, writeLines, writeRecord } from './helpers.mjs';

test('socket addresses percent-encode unusual bytes and decode back', () => {
  assert.equal(socketAddress('/tmp/cc-socks/12.sock'), 'uds:/tmp/cc-socks/12.sock');
  const odd = '/tmp/my socks/é.sock';
  assert.equal(socketAddress(odd), 'uds:/tmp/my%20socks/%C3%A9.sock');
  assert.equal(socketPathOf(socketAddress(odd)), odd);
  assert.equal(socketPathOf('fake-claude'), undefined);
  assert.equal(socketPathOf('uds:relative.sock'), undefined);
  assert.equal(socketPathOf('uds:/tmp/a%00.sock'), undefined);
  assert.equal(socketPathOf('uds:/tmp/%zz'), undefined);
});

test('wrapper round-trips and strips characters that would break the tag', () => {
  const wrapped = wrapContent('uds:/tmp/a.sock', 'codex-"x"<y>', 'line 1\nline 2');
  assert.equal(wrapped, '<cross-session-message from="uds:/tmp/a.sock" from-name="codex-xy">\nline 1\nline 2\n</cross-session-message>');
  assert.deepEqual(parseWrapper(wrapped), { from: 'uds:/tmp/a.sock', fromName: 'codex-xy', body: 'line 1\nline 2' });
});

test('parses the attributes Claude Code itself writes', () => {
  const content =
    '<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-session="s1" hop-chain="h" from-name="main" from-mode="bypass">\nhi\n</cross-session-message>';
  assert.deepEqual(parseWrapper(content), {
    from: 'uds:/tmp/cc-socks/1.sock',
    fromSession: 's1',
    fromName: 'main',
    fromMode: 'bypass',
    body: 'hi',
  });
});

test('encodeFrame writes one NDJSON line with no from-mode', () => {
  const line = encodeFrame('uds:/tmp/a.sock', 'codex-x', 'hello', 'id-1');
  assert.ok(line.endsWith('\n'));
  const frame = JSON.parse(line);
  assert.equal(frame.msg_id, 'id-1');
  assert.equal(frame.type, 'user');
  assert.equal(frame.priority, 'next');
  assert.equal(frame.from, 'uds:/tmp/a.sock');
  assert.doesNotMatch(frame.message.content, /from-mode/);
});

test('parseFrameLine reads messages and statuses and ignores the rest', () => {
  const message = parseFrameLine(JSON.stringify(claudeFrame({ from: 'uds:/tmp/c.sock', fromName: 'main', text: 'yo', msgId: 'native-id' })));
  assert.deepEqual(message, { kind: 'message', message: { id: 'native-id', from: 'uds:/tmp/c.sock', fromName: 'main', text: 'yo' } });

  const status = parseFrameLine(
    JSON.stringify({ type: 'control', action: 'peer_message_status', status: 'held', reason: 'needs approval', orig_msg_id: 'm1' })
  );
  assert.deepEqual(status, { kind: 'status', status: { status: 'held', reason: 'needs approval', origMsgId: 'm1' } });

  const bare = parseFrameLine(JSON.stringify({ type: 'user', from: 'uds:/tmp/c.sock', message: { content: 'not wrapped' } }));
  assert.deepEqual(bare.message, { from: 'uds:/tmp/c.sock', text: 'not wrapped' });

  assert.equal(parseFrameLine(JSON.stringify({ type: 'auth', token: 'secret' })), null);
  assert.equal(parseFrameLine('not json'), null);
  assert.equal(parseFrameLine('null'), null);
  assert.equal(parseFrameLine(JSON.stringify({ ...claudeFrame({ from: 'uds:/tmp/c.sock', text: 'x' }), from: 'uds:/tmp/other.sock' })), null);
  assert.equal(parseFrameLine(JSON.stringify({ type: 'user', msg_id: {}, message: { content: 'x' } })), null);
});

test('parseStatStartTime handles spaces in the command name', () => {
  const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
  fields[19] = '987654';
  assert.equal(parseStatStartTime(`1234 (my odd (proc)) ${fields.join(' ')}`), '987654');
});

test('readRecords skips torn and foreign files', (t) => {
  const dir = tempDir(t);
  writeRecord(dir, { pid: 1, messagingSocketPath: '/tmp/1.sock', name: 'ok' });
  fs.writeFileSync(path.join(dir, '2.json'), '{"pid": 2, "messag');
  fs.writeFileSync(path.join(dir, '3.json'), '{"something": "else"}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'hi');
  assert.deepEqual(readRecords(dir).map((r) => r.name), ['ok']);
  assert.deepEqual(readRecords(path.join(dir, 'missing')), []);
});

test('readRecords ignores unsafe and mismatched registry entries', (t) => {
  const dir = tempDir(t);
  writeRecord(dir, { pid: 10, messagingSocketPath: '/tmp/10.sock', name: 'safe' });
  writeRecord(dir, { pid: 11, messagingSocketPath: 'relative.sock', name: 'relative' });
  fs.writeFileSync(path.join(dir, '12.json'), JSON.stringify({ pid: 13, messagingSocketPath: '/tmp/13.sock' }));
  fs.symlinkSync(path.join(dir, '10.json'), path.join(dir, '14.json'));
  writeRecord(dir, { pid: 15, messagingSocketPath: '/tmp/15.sock', name: 'writable' });
  fs.chmodSync(path.join(dir, '15.json'), 0o666);
  fs.writeFileSync(path.join(dir, '16.json'), ' '.repeat(65 * 1024));
  assert.deepEqual(readRecords(dir).map((r) => r.name), ['safe']);
});

test('listSessions keeps live records with matching start times', async (t) => {
  const config = tempDir(t);
  const registry = path.join(config, 'sessions');
  const gone = await deadPid();
  writeRecord(registry, { pid: process.pid, procStart: 'Mon Oct 27  1:00:00 2026', kind: 'interactive', name: 'live', messagingSocketPath: '/tmp/cc-socks/a.sock', updatedAt: 2 });
  writeRecord(registry, { pid: gone, procStart: 'x', kind: 'interactive', name: 'dead', messagingSocketPath: '/tmp/cc-socks/b.sock' });
  const readStarts = async () => new Map([[process.pid, 'Mon Oct 27 1:00:00 2026']]);

  const sessions = await listSessions({ env: { CLAUDE_CONFIG_DIR: config }, readStarts });
  assert.deepEqual(sessions.map((s) => [s.name, s.claude, s.address]), [['live', true, 'uds:/tmp/cc-socks/a.sock']]);

  // A reused pid: same pid, different start time
  const reused = await listSessions({ env: { CLAUDE_CONFIG_DIR: config }, readStarts: async () => new Map([[process.pid, 'Tue Oct 28 2:00:00 2026']]) });
  assert.equal(reused.length, 0);

  // Start times unreadable: do not risk routing to a reused pid.
  const unchecked = await listSessions({ env: { CLAUDE_CONFIG_DIR: config }, readStarts: async () => { throw new Error('no ps'); } });
  assert.equal(unchecked.length, 0);
});

test('listSessions rejects a matching PID from a different PID namespace', async (t) => {
  const config = tempDir(t);
  const registry = path.join(config, 'sessions');
  writeRecord(registry, { pid: process.pid, procStart: 'same', pidDomain: 'foreign', messagingSocketPath: '/tmp/foreign.sock' });
  const opts = { env: { CLAUDE_CONFIG_DIR: config }, pidDomain: 'here', readStarts: async () => new Map([[process.pid, 'same']]) };
  assert.equal((await listSessions(opts)).length, 0);
  writeRecord(registry, { pid: process.pid, procStart: 'same', pidDomain: 'here', messagingSocketPath: '/tmp/local.sock' });
  assert.equal((await listSessions(opts)).length, 1);
});

test('resolveTarget rejects every ambiguous name and accepts exact addresses', () => {
  const s = (name, claude, pid) => ({ name, claude, pid, cwd: `/w/${pid}`, socketPath: `/tmp/cc-socks/${pid}.sock`, address: `uds:/tmp/cc-socks/${pid}.sock` });
  const sessions = [s('main', true, 1), s('main', false, 2), s('dup', true, 3), s('dup', true, 4), s('script', false, 5), s('peers', false, 6), s('peers', false, 7)];
  assert.throws(() => resolveTarget('main', sessions), /Several sessions are named/);
  assert.throws(() => resolveTarget('peers', sessions), /Several sessions are named/);
  assert.equal(resolveTarget('script', sessions).pid, 5);
  assert.equal(resolveTarget(' uds:/tmp/cc-socks/3.sock ', sessions).pid, 3);
  assert.deepEqual(resolveTarget('uds:/tmp/elsewhere.sock', sessions), { socketPath: '/tmp/elsewhere.sock', address: 'uds:/tmp/elsewhere.sock', claude: false });
  assert.throws(() => resolveTarget('dup', sessions), /Several sessions are named "dup".*uds:\/tmp\/cc-socks\/3\.sock.*uds:\/tmp\/cc-socks\/4\.sock/);
  assert.throws(() => resolveTarget('uds:relative.sock', sessions), /Invalid Unix socket address/);
  assert.throws(() => resolveTarget('nope', sessions), /No live session is named "nope"\. Claude Code sessions: "main", "dup", "dup"\./);
  assert.throws(() => resolveTarget('nope', []), /No Claude Code sessions are running/);
});

test('naming helpers', () => {
  assert.equal(slugify('My Project (v2)!'), 'my-project-v2');
  assert.equal(slugify('---'), '');
  assert.equal(uniqueName('codex-x', [{ name: 'codex-x' }, { name: 'codex-x-2' }]), 'codex-x-3');
  assert.equal(uniqueName('codex-y', [{ name: 'codex-x' }]), 'codex-y');
  assert.equal(socketDirFor([{ claude: true, socketPath: '/run/a/1.sock' }, { claude: false, socketPath: '/x/2.sock' }]), '/run/a');
  assert.equal(socketDirFor([]), '/tmp/cc-socks');
});

/** A peer and a fake Claude Code session registered in temp folders. */
async function setup(t, onFrame, overrides = {}) {
  const config = tempDir(t);
  const socks = tempDir(t, 'ccs-');
  const env = { CLAUDE_CONFIG_DIR: config };
  const registry = path.join(config, 'sessions');
  const claude = await fakeClaude(t, path.join(socks, `${process.pid}.sock`), onFrame);
  writeRecord(registry, { pid: process.pid, procStart: 'start', kind: 'interactive', name: 'fake-claude', messagingSocketPath: claude.socketPath, cwd: '/w' });
  const messages = [];
  const statuses = [];
  const peer = await createPeer({
    name: 'codex-test',
    version: '9.9.9',
    cwd: '/project',
    env,
    pid: 4_000_001,
    socketDir: socks,
    readProcStart: async () => 'peer-start',
    readPidDomain: async () => 'darwin',
    readStarts: async () => new Map([[process.pid, 'start']]),
    statusWaitMs: 300,
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    ...overrides,
  });
  t.after(() => peer.close());
  return { peer, claude, registry, socks, messages, statuses };
}

/** A receiver with explicit control of its stream lifetime, independent of receipt delivery. */
async function rawReceiver(t, socketPath, onFrame) {
  const frames = [];
  const connections = [];
  const errors = [];
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    connections.push(conn);
    let buffer = '';
    conn.setEncoding('utf8');
    conn.on('error', () => {});
    conn.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const frame = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        frames.push(frame);
        Promise.resolve(onFrame(frame, conn)).catch((err) => errors.push(err));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  fs.chmodSync(socketPath, 0o600);
  t.after(() => {
    for (const conn of connections) conn.destroy();
    server.close();
  });
  return { frames, connections, errors };
}

test('createPeer registers, sends, receives and cleans up', async (t) => {
  const { peer, claude, registry, socks, messages } = await setup(t);
  const recordFile = path.join(registry, '4000001.json');
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(record.name, 'codex-test');
  assert.equal(record.cwd, '/project');
  assert.equal(record.procStart, 'peer-start');
  assert.equal(record.entrypoint, 'codex-claude-agy-bridge');
  assert.equal(record.version, 'codex-claude-agy-bridge@9.9.9');
  assert.equal(record.kind, undefined);
  assert.equal(record.messagingSocketPath, path.join(socks, '4000001.sock'));
  assert.equal(fs.statSync(record.messagingSocketPath).mode & 0o777, 0o600);

  const sessions = await peer.sessions();
  assert.deepEqual(sessions.map((s) => s.name), ['fake-claude']);

  const result = await peer.send('fake-claude', 'please review a.js');
  assert.equal(result.status, 'delivered');
  await waitFor(() => claude.frames.length === 1, { what: 'frame at fake Claude' });
  const frame = claude.frames[0];
  assert.equal(frame.msg_id, result.msgId);
  assert.deepEqual(parseWrapper(frame.message.content), { from: peer.info().address, fromName: 'codex-test', body: 'please review a.js' });

  await writeLines(peer.info().socketPath, [claudeFrame({ from: socketAddress(claude.socketPath), fromName: 'fake-claude', text: 'looks good', msgId: 'reply-native-id' })]);
  await waitFor(() => messages.length === 1, { what: 'inbound message' });
  assert.equal(messages[0].fromName, 'fake-claude');
  assert.equal(messages[0].text, 'looks good');
  assert.equal(messages[0].id, 'reply-native-id');
  await waitFor(() => claude.frames.some((f) => f.type === 'control' && f.orig_msg_id === 'reply-native-id'), { what: 'inbox acceptance receipt' });
  const receipt = claude.frames.find((f) => f.orig_msg_id === 'reply-native-id');
  assert.equal(receipt.status, 'delivered');
  assert.match(receipt.reason, /host consumption is not confirmed/);

  peer.rename('codex-renamed', '/other');
  const renamed = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(renamed.name, 'codex-renamed');
  assert.equal(renamed.cwd, '/other');
  assert.equal(peer.info().name, 'codex-renamed');

  await assert.rejects(peer.send(peer.info().address, 'loop'), /this bridge itself/);
  await assert.rejects(peer.send('nobody', 'x'), /No live session is named "nobody"/);

  peer.close();
  assert.equal(fs.existsSync(recordFile), false);
  assert.equal(fs.existsSync(path.join(socks, '4000001.sock')), false);
  await assert.rejects(peer.send('fake-claude', 'x'), /shut down/);
});

test('send reports a held message, and later statuses become notices', async (t) => {
  const { peer, statuses } = await setup(t, (frame) => [
    { type: 'control', action: 'peer_message_status', status: 'held', reason: 'awaiting approval', orig_msg_id: frame.msg_id },
  ]);
  const result = await peer.send('fake-claude', 'hello');
  assert.equal(result.status, 'held');
  assert.equal(result.reason, 'awaiting approval');

  await writeLines(peer.info().socketPath, [
    { type: 'control', action: 'peer_message_status', status: 'expired', orig_msg_id: result.msgId },
  ]);
  await waitFor(() => statuses.length === 1, { what: 'late status' });
  assert.deepEqual(statuses[0], { status: 'expired', origMsgId: result.msgId, to: 'fake-claude' });
});

test('a successful socket write without a receipt is unconfirmed, never delivered', async (t) => {
  const { peer, claude } = await setup(t, () => undefined);
  const result = await peer.send('fake-claude', 'one attempt only');
  assert.equal(result.status, 'unconfirmed');
  assert.match(result.reason, /do not automatically resend/);
  assert.equal(claude.frames.filter((f) => f.type === 'user').length, 1);
});

test('a receiver reset after the frame leaves delivery unconfirmed and preserves late receipts', async (t) => {
  const { peer, socks, statuses } = await setup(t);
  const target = socketAddress(path.join(socks, 'reset.sock'));
  const receiver = await rawReceiver(t, socketPathOf(target), (_frame, conn) => conn.destroy());
  const result = await peer.send(target, 'the receiver may already have accepted this');
  assert.equal(result.status, 'unconfirmed');
  assert.match(result.reason, /do not automatically resend/);
  assert.equal(receiver.frames.length, 1);
  assert.equal(receiver.frames[0].msg_id, result.msgId);

  await writeLines(peer.info().socketPath, [
    { type: 'control', action: 'peer_message_status', status: 'delivered', orig_msg_id: result.msgId },
  ]);
  await waitFor(() => statuses.length === 1, { what: 'late receipt after reset' });
  assert.deepEqual(statuses, [{ status: 'delivered', origMsgId: result.msgId, to: target }]);
  assert.deepEqual(receiver.errors, []);
});

test('a correlated receipt survives the recipient closing the send stream early', async (t) => {
  const { peer, socks } = await setup(t);
  const target = socketAddress(path.join(socks, 'receipt-reset.sock'));
  const receiver = await rawReceiver(t, socketPathOf(target), async (frame, conn) => {
    await writeLines(socketPathOf(frame.from), [
      { type: 'control', action: 'peer_message_status', status: 'delivered', orig_msg_id: frame.msg_id },
    ]);
    conn.destroy();
  });
  const result = await peer.send(target, 'receipt is authoritative');
  assert.equal(result.status, 'delivered');
  assert.equal(receiver.frames.length, 1);
  assert.deepEqual(receiver.errors, []);
});

test('a recipient keeping its write side open cannot stall a confirmed send', async (t) => {
  const { peer, socks } = await setup(t);
  const target = socketAddress(path.join(socks, 'half-open.sock'));
  const receiver = await rawReceiver(t, socketPathOf(target), async (frame) => {
    await writeLines(socketPathOf(frame.from), [
      { type: 'control', action: 'peer_message_status', status: 'delivered', orig_msg_id: frame.msg_id },
    ]);
    // Deliberately never end() the original connection. Receipts use a different socket.
  });
  const result = await peer.send(target, 'do not wait for remote EOF');
  assert.equal(result.status, 'delivered');
  await waitFor(() => receiver.connections[0]?.readableEnded, { what: 'sender half-close' });
  assert.equal(receiver.connections[0].writableEnded, false);
  assert.deepEqual(receiver.errors, []);
});

test('a refused connection before any write remains a definite send failure', async (t) => {
  const { peer, socks, statuses } = await setup(t);
  const socket = path.join(socks, 'stale-recipient.sock');
  await promisify(execFile)(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', socket]);
  fs.chmodSync(socket, 0o600);
  await assert.rejects(peer.send(socketAddress(socket), 'never written'), /Could not reach the session/);
  assert.deepEqual(statuses, []);
});

test('a terminal status following held in the same packet is not swallowed', async (t) => {
  const { peer, statuses } = await setup(t, (frame) => [
    { type: 'control', action: 'peer_message_status', status: 'held', orig_msg_id: frame.msg_id },
    { type: 'control', action: 'peer_message_status', status: 'delivered', orig_msg_id: frame.msg_id },
  ]);
  const result = await peer.send('fake-claude', 'short approval');
  assert.equal(result.status, 'held');
  assert.deepEqual(statuses, [{ status: 'delivered', origMsgId: result.msgId, to: 'fake-claude' }]);
});

test('unrelated and missing receipt IDs cannot confirm delivery or create notices', async (t) => {
  const { peer, statuses } = await setup(t, () => [
    { type: 'control', action: 'peer_message_status', status: 'delivered', orig_msg_id: 'some-other-send' },
    { type: 'control', action: 'peer_message_status', status: 'delivered' },
  ]);
  const result = await peer.send('fake-claude', 'check correlation');
  assert.equal(result.status, 'unconfirmed');
  assert.deepEqual(statuses, []);
});

test('a persistence failure refuses the message instead of sending a positive receipt', async (t) => {
  const errors = [];
  const { peer, claude } = await setup(t, undefined, {
    onMessage() { throw new Error('simulated disk full'); },
    onError(error) { errors.push(error.message); },
  });
  await writeLines(peer.info().socketPath, [claudeFrame({ from: socketAddress(claude.socketPath), fromName: 'fake-claude', text: 'must survive', msgId: 'disk-full' })]);
  await waitFor(() => claude.frames.some((f) => f.orig_msg_id === 'disk-full'), { what: 'refusal receipt' });
  assert.equal(claude.frames.find((f) => f.orig_msg_id === 'disk-full').status, 'refused');
  assert.deepEqual(errors, ['simulated disk full']);
  assert.equal((await peer.send('fake-claude', 'server still alive')).status, 'delivered');
});

test('an already persisted duplicate is acknowledged using its original message ID', async (t) => {
  const { peer, claude } = await setup(t, undefined, { onMessage() { return false; } });
  await writeLines(peer.info().socketPath, [claudeFrame({ from: socketAddress(claude.socketPath), fromName: 'fake-claude', text: 'duplicate', msgId: 'original-id' })]);
  await waitFor(() => claude.frames.some((f) => f.orig_msg_id === 'original-id'), { what: 'duplicate receipt' });
  assert.equal(claude.frames.find((f) => f.orig_msg_id === 'original-id').status, 'delivered');
});

test('an accidentally asynchronous inbox callback cannot produce a false receipt or crash', async (t) => {
  const { peer, claude } = await setup(t, undefined, {
    async onMessage() { throw new Error('delayed disk error'); },
    onError() { throw new Error('diagnostics failed too'); },
  });
  await writeLines(peer.info().socketPath, [claudeFrame({ from: socketAddress(claude.socketPath), fromName: 'fake-claude', text: 'must not ACK early', msgId: 'async-write' })]);
  await waitFor(() => claude.frames.some((f) => f.orig_msg_id === 'async-write'), { what: 'async callback refusal' });
  assert.equal(claude.frames.find((f) => f.orig_msg_id === 'async-write').status, 'refused');
  assert.equal((await peer.send('fake-claude', 'still healthy')).status, 'delivered');
});

test('explicit addresses cannot write to ordinary files or symlinks', async (t) => {
  const { peer, claude, socks } = await setup(t);
  const file = path.join(socks, 'ordinary');
  const link = path.join(socks, 'alias.sock');
  fs.writeFileSync(file, 'original');
  fs.symlinkSync(claude.socketPath, link);
  await assert.rejects(peer.send(socketAddress(file), 'x'), /Unsafe Unix socket/);
  await assert.rejects(peer.send(socketAddress(link), 'x'), /Unsafe Unix socket/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.equal(claude.frames.length, 0);
});

test('peer shutdown preserves a registry entry replaced by another process', async (t) => {
  const { peer, registry } = await setup(t);
  const file = path.join(registry, '4000001.json');
  const replacement = path.join(registry, 'replacement');
  fs.writeFileSync(replacement, 'replacement entry');
  fs.renameSync(replacement, file);
  peer.close();
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement entry');
});

test('unsafe writable socket directories are refused before listening', async (t) => {
  const config = tempDir(t);
  const socks = tempDir(t, 'ccs-');
  fs.chmodSync(socks, 0o777);
  await assert.rejects(createPeer({
    name: 'x', version: '1', env: { CLAUDE_CONFIG_DIR: config }, socketDir: socks,
    readProcStart: async () => 'start', readPidDomain: async () => 'local',
  }), /Unsafe directory/);
});

test('a stale socket is replaced, but live sockets and ordinary files are refused', async (t) => {
  const config = tempDir(t);
  const socks = tempDir(t, 'ccs-');
  const opts = {
    name: 'codex-a',
    version: '1',
    env: { CLAUDE_CONFIG_DIR: config },
    pid: 4_000_002,
    socketDir: socks,
    readProcStart: async () => 's',
    readPidDomain: async () => 'darwin',
    readStarts: async () => new Map(),
  };
  const socket = path.join(socks, '4000002.sock');
  fs.writeFileSync(socket, 'do not delete');
  await assert.rejects(createPeer(opts), /Unsafe Unix socket/);
  assert.equal(fs.readFileSync(socket, 'utf8'), 'do not delete');
  fs.unlinkSync(socket);
  await promisify(execFile)(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', socket]);
  fs.chmodSync(socket, 0o600);
  const peer = await createPeer(opts);
  t.after(() => peer.close());
  await assert.rejects(createPeer(opts), /already listening/);
});

test('unsupported platforms are refused', async () => {
  await assert.rejects(createPeer({ name: 'x', version: '1', platform: 'win32' }), /isn't supported on win32/);
});
