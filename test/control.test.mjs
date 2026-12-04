import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createControlServer } from '../plugins/claude-bridge/server/control.mjs';
import { callControl } from '../plugins/claude-bridge/server/cli.mjs';
import { createInbox } from '../plugins/claude-bridge/server/inbox.mjs';
import { acquireLocalOwnership } from '../plugins/claude-bridge/server/inbox-store.mjs';
import { tempDir, waitFor } from './helpers.mjs';

test('control startup refuses a live owner and preserves its endpoint', async (t) => {
  const socketPath = path.join(tempDir(t), 'ctrl');
  const server = await createControlServer({ socketPath, handler: async () => 'first' });
  t.after(() => server.close());
  const inode = fs.lstatSync(socketPath).ino;
  await assert.rejects(createControlServer({ socketPath, handler: async () => 'second' }), /already owns/);
  assert.equal(fs.lstatSync(socketPath).ino, inode);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(await callControl(socketPath, { tool: 'test' }), 'first');
});

test('control startup never removes an ordinary file or symlink', async (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'file');
  const link = path.join(root, 'link');
  fs.writeFileSync(file, 'preserve');
  fs.symlinkSync(file, link);
  for (const socketPath of [file, link]) {
    await assert.rejects(createControlServer({ socketPath, handler: async () => '' }), /non-socket/);
    assert.deepEqual(fs.readdirSync(`${socketPath}.locks`), [], 'failed startup must release its owner');
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'preserve');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test('control acquisition refuses a competing owner before probing or binding', async (t) => {
  const socketPath = path.join(tempDir(t), 'ctrl');
  const release = acquireLocalOwnership(socketPath, { label: 'Control socket' });
  try {
    await assert.rejects(createControlServer({ socketPath, handler: async () => 'wrong owner' }), /already owns this control socket/);
    assert.equal(fs.existsSync(socketPath), false);
    assert.equal(fs.readdirSync(`${socketPath}.locks`).length, 1, 'the original owner must survive');
  } finally {
    release();
  }
  assert.deepEqual(fs.readdirSync(`${socketPath}.locks`), []);
});

test('concurrent stale-control recovery permits one owner and later cleanup preserves its successor', async (t) => {
  const socketPath = path.join(tempDir(t), 'ctrl');
  const module = new URL('../plugins/claude-bridge/server/control.mjs', import.meta.url).href;
  // Exit without close(): leave both a stale socket inode and a stale PID/start lock.
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createControlServer } from ${JSON.stringify(module)};
    await createControlServer({ socketPath: ${JSON.stringify(socketPath)}, handler: async () => 'old' });
    process.exit(0);
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(crashed.status, 0, crashed.stderr);
  assert.equal(fs.lstatSync(socketPath).isSocket(), true);
  assert.equal(fs.readdirSync(`${socketPath}.locks`).length, 1);

  const results = await Promise.allSettled([
    createControlServer({ socketPath, handler: async () => 'first' }),
    createControlServer({ socketPath, handler: async () => 'second' }),
  ]);
  const winners = results.filter((r) => r.status === 'fulfilled');
  const losers = results.filter((r) => r.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.match(losers[0].reason.message, /already owns this control socket/);
  const winner = winners[0].value;
  t.after(() => winner.close());
  assert.equal(fs.readdirSync(`${socketPath}.locks`).length, 1);
  assert.equal(await callControl(socketPath, {}), 'first');
  winner.close();
  assert.deepEqual(fs.readdirSync(`${socketPath}.locks`), []);

  const successor = await createControlServer({ socketPath, handler: async () => 'successor' });
  t.after(() => successor.close());
  const inode = fs.lstatSync(socketPath).ino;
  winner.close(); // A repeated old-owner cleanup cannot remove the replacement endpoint.
  assert.equal(fs.lstatSync(socketPath).ino, inode);
  assert.equal(await callControl(socketPath, {}), 'successor');
});

test('disconnecting a control read aborts it before it can consume a later message', async (t) => {
  const socketPath = path.join(tempDir(t), 'ctrl');
  const inbox = createInbox({ push: null });
  t.after(() => inbox.close());
  const server = await createControlServer({ socketPath, handler: async (req, signal) => JSON.stringify(await inbox.wait(30, signal)) });
  t.after(() => server.close());
  const client = net.createConnection(socketPath);
  client.on('error', () => {});
  t.after(() => client.destroy());
  await new Promise((resolve) => client.once('connect', resolve));
  client.write('{}\n');
  await waitFor(() => inbox.status().waiting === 1);
  client.destroy();
  await waitFor(() => inbox.status().waiting === 0, { what: 'disconnected reader cancellation' });
  inbox.add({ from: 'test-peer', id: 'after-disconnect', text: 'keep me' });
  assert.equal(inbox.take().messages[0].text, 'keep me');
});

test('oversized or pipelined control requests do not perform an operation', async (t) => {
  const socketPath = path.join(tempDir(t), 'ctrl');
  let calls = 0;
  const server = await createControlServer({ socketPath, maxRequestBytes: 128, handler: async () => { calls++; return 'called'; } });
  t.after(() => server.close());
  for (const payload of ['x'.repeat(129), '{}\n{}\n']) {
    await new Promise((resolve, reject) => {
      const conn = net.createConnection(socketPath, () => conn.write(payload));
      conn.on('data', () => {});
      conn.on('end', () => conn.end());
      conn.once('close', resolve);
      conn.once('error', reject);
      conn.setTimeout(2000, () => { conn.destroy(); reject(new Error('control connection did not close')); });
    });
  }
  assert.equal(calls, 0);
});
