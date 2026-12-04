import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInbox } from '../plugins/claude-bridge/server/inbox.mjs';
import { tempDir, waitFor } from './helpers.mjs';

const msg = (text) => ({ id: text, from: 'uds:/tmp/c.sock', fromName: 'main', text, ts: 0 });

test('messages are pushed in one batch after the debounce', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch.map((m) => m.text)), debounceMs: 30 });
  inbox.add(msg('a'));
  inbox.add(msg('b'));
  await waitFor(() => pushed.length === 1, { what: 'push' });
  assert.deepEqual(pushed, [['a', 'b']]);
  const taken = inbox.take();
  assert.deepEqual(taken.messages, []);
  assert.equal(taken.pushedSinceRead, 2);
  assert.equal(inbox.take().pushedSinceRead, 0);
  inbox.close();
});

test('a waiting read gets the message and nothing is pushed', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch), debounceMs: 30 });
  const reading = inbox.wait(5);
  setTimeout(() => inbox.add(msg('reply')), 20);
  const { messages } = await reading;
  assert.deepEqual(messages.map((m) => m.text), ['reply']);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pushed.length, 0);
  inbox.close();
});

test('a read during the debounce takes the message before it is pushed', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch), debounceMs: 50 });
  inbox.add(msg('quick'));
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['quick']);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pushed.length, 0);
  inbox.close();
});

test('a failed push leaves the messages unread', async () => {
  const errors = [];
  const inbox = createInbox({ push: async () => { throw new Error('no thread'); }, debounceMs: 10, onPushError: (e) => errors.push(e) });
  inbox.add(msg('kept'));
  await waitFor(() => errors.length === 1, { what: 'push error' });
  assert.equal(inbox.status().lastPushError, 'no thread');
  assert.equal(inbox.status().unread, 1);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['kept']);
  inbox.close();
});

test('without push, messages wait for a read; notices come along', async () => {
  const inbox = createInbox({ push: null });
  inbox.add(msg('x'));
  inbox.notice('Your message to "main" is now expired.');
  await new Promise((r) => setTimeout(r, 30));
  const taken = inbox.take();
  assert.deepEqual(taken.messages.map((m) => m.text), ['x']);
  assert.deepEqual(taken.notices, ['Your message to "main" is now expired.']);
  assert.deepEqual(inbox.take(), { messages: [], notices: [], pushedSinceRead: 0 });
  inbox.close();
});

test('wait times out empty, and stops early when aborted', async () => {
  const inbox = createInbox({ push: null });
  const started = Date.now();
  assert.deepEqual((await inbox.wait(0.05)).messages, []);
  assert.ok(Date.now() - started >= 40);

  const controller = new AbortController();
  const reading = inbox.wait(30, controller.signal);
  setTimeout(() => controller.abort(), 20);
  assert.deepEqual((await reading).messages, []);
  assert.equal(inbox.status().waiting, 0);
  inbox.close();
});

test('a read during a push reports in flight, never successful delivery', async () => {
  let release;
  const inbox = createInbox({ push: () => new Promise((r) => (release = r)), debounceMs: 10 });
  inbox.add(msg('in flight'));
  await waitFor(() => release, { what: 'push start' });
  const taken = inbox.take();
  assert.deepEqual(taken.messages, []);
  assert.equal(taken.pushedSinceRead, 0);
  assert.equal(taken.pushing, 1);
  release();
  await waitFor(() => inbox.status().pushing === 0, { what: 'push completion' });
  assert.equal(inbox.take().pushedSinceRead, 1);
  inbox.close();
});

test('a read waiting during a failed push receives the original message once', async () => {
  let reject;
  const inbox = createInbox({ push: () => new Promise((_, r) => (reject = r)), debounceMs: 1 });
  inbox.add(msg('retry'));
  await waitFor(() => reject);
  const reading = inbox.wait(2);
  reject(new Error('host unavailable'));
  assert.deepEqual((await reading).messages.map((m) => m.text), ['retry']);
  assert.deepEqual(inbox.take().messages, []);
  inbox.close();
});

test('pushes are serialized and messages arriving during one remain ordered', async () => {
  const batches = [];
  const releases = [];
  const inbox = createInbox({ push: (batch) => {
    batches.push(batch.map((m) => m.text));
    return new Promise((r) => releases.push(r));
  }, debounceMs: 1 });
  inbox.add(msg('first'));
  await waitFor(() => releases.length === 1);
  inbox.add(msg('second'));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(releases.length, 1);
  releases[0]();
  await waitFor(() => releases.length === 2);
  assert.deepEqual(batches, [['first'], ['second']]);
  releases[1]();
  await waitFor(() => inbox.status().pushing === 0);
  assert.equal(inbox.take().pushedSinceRead, 2);
  inbox.close();
});

test('cancelled readers never consume a message whose response will be suppressed', async () => {
  const inbox = createInbox({ push: null });
  const controller = new AbortController();
  const reading = inbox.wait(30, controller.signal);
  inbox.add(msg('still here'));
  controller.abort();
  assert.deepEqual((await reading).messages, []);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['still here']);
  inbox.close();
});

test('a cancelled waiter resumes automatic delivery of its unconsumed message', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => pushed.push(batch), debounceMs: 1 });
  const controller = new AbortController();
  const reading = inbox.wait(30, controller.signal);
  inbox.add(msg('push after cancellation'));
  controller.abort();
  assert.deepEqual((await reading).messages, []);
  await waitFor(() => pushed.length === 1);
  assert.equal(pushed[0][0].text, 'push after cancellation');
  inbox.close();
});

test('delivery notice memory is bounded with explicit overflow reporting', async () => {
  const inbox = createInbox({ push: null });
  for (let i = 0; i < 1100; i++) inbox.notice('update');
  assert.equal(inbox.status().notices, 1001);
  const updates = inbox.take().notices;
  assert.equal(updates.length, 1001);
  assert.match(updates.at(-1), /100 additional delivery updates.*not retained/);
  inbox.notice('x'.repeat(100_000));
  assert.equal(inbox.status().notices, 1);
  assert.match((await inbox.wait(60)).notices[0], /1 additional delivery updates/);
  assert.equal(inbox.status().notices, 0);
  inbox.close();
});

test('uncertain host delivery remains readable and new arrivals never automatically retry it', async () => {
  const pushed = [];
  const inbox = createInbox({ push: async (batch) => {
    pushed.push(batch.map((m) => m.text));
    if (pushed.length === 1) throw Object.assign(new Error('host queue timed out'), { deliveryUncertain: true });
  }, debounceMs: 1 });
  inbox.add(msg('uncertain'));
  await waitFor(() => inbox.status().unconfirmed === 1);
  inbox.add(msg('new'));
  await waitFor(() => pushed.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushed, [['uncertain'], ['new']]);
  const read = inbox.take();
  assert.deepEqual(read.messages.map((m) => m.text), ['uncertain']);
  assert.equal(read.unconfirmed, 1);
  assert.equal(read.pushedSinceRead, 1);
  inbox.close();
});

test('new arrivals during an uncertain push continue without retrying the uncertain batch', async () => {
  const pushes = [];
  let reject;
  const inbox = createInbox({ debounceMs: 1, push: (batch) => {
    pushes.push(batch.map((m) => m.text));
    return pushes.length === 1 ? new Promise((_, r) => (reject = r)) : Promise.resolve();
  } });
  inbox.add(msg('first'));
  await waitFor(() => reject);
  inbox.add(msg('second'));
  reject(Object.assign(new Error('unknown'), { deliveryUncertain: true }));
  await waitFor(() => pushes.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushes, [['first'], ['second']]);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['first']);
  inbox.close();
});

const inboxFile = (t) => path.join(tempDir(t), 'state', 'codex-thread.json');

test('durable acceptance, restart recovery, completed reads and deduplication', (t) => {
  const file = inboxFile(t);
  const first = createInbox({ push: null, journalPath: file });
  assert.equal(first.add(msg('one')), true);
  // The accepted message is already on disk before add returns.
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages[0].text, 'one');
  assert.equal(first.add(msg('one')), false);
  assert.throws(() => first.add({ ...msg('one'), text: 'different' }), /different content/);
  first.close();
  const recovered = createInbox({ push: null, journalPath: file });
  assert.equal(recovered.add(msg('one')), false);
  assert.deepEqual(recovered.take().messages.map((m) => m.text), ['one']);
  recovered.close();
  const complete = createInbox({ push: null, journalPath: file });
  assert.equal(complete.add(msg('one')), false);
  assert.deepEqual(complete.take().messages, []);
  complete.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test('recovered pending messages push once and successful completion is persisted', async (t) => {
  const file = inboxFile(t);
  const original = createInbox({ push: null, journalPath: file });
  original.add(msg('replay'));
  original.close();
  const pushes = [];
  const recovered = createInbox({ journalPath: file, push: async (batch) => pushes.push(batch), debounceMs: 1 });
  await waitFor(() => pushes.length === 1 && recovered.status().pushing === 0);
  assert.equal(pushes[0][0].text, 'replay');
  recovered.close();
  const next = createInbox({ push: null, journalPath: file });
  assert.deepEqual(next.take().messages, []);
  assert.equal(next.add(msg('replay')), false);
  next.close();
});

test('failed push survives restart and shutdown during push preserves pending recovery', async (t) => {
  const file = inboxFile(t);
  const first = createInbox({ journalPath: file, push: async () => { throw new Error('offline'); }, debounceMs: 1 });
  first.add(msg('saved'));
  await waitFor(() => first.status().lastPushError);
  first.close();
  let release;
  const second = createInbox({ journalPath: file, push: () => new Promise((r) => (release = r)), debounceMs: 1 });
  await waitFor(() => release);
  second.close();
  const third = createInbox({ journalPath: file, push: null });
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(third.take().messages.map((m) => m.text), ['saved']);
  third.close();
});

test('one session has one writer, persistence cannot switch session or adopt unpersisted messages', (t) => {
  const file = inboxFile(t);
  const first = createInbox({ push: null });
  first.enablePersistence(file);
  first.enablePersistence(file);
  assert.throws(() => createInbox({ journalPath: file }), /already open/);
  assert.throws(() => first.enablePersistence(`${file}.other`), /rebind/);
  first.close();
  const next = createInbox({ journalPath: file });
  next.close();
  const used = createInbox({ push: null });
  used.add(msg('volatile'));
  assert.throws(() => used.enablePersistence(file), /before accepting/);
  used.close();
});

test('crashed owner lock is reclaimed and its accepted messages recover', (t) => {
  const file = inboxFile(t);
  const module = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createInbox } from ${JSON.stringify(module)};
    const inbox = createInbox({ push: null, journalPath: ${JSON.stringify(file)} });
    inbox.add(${JSON.stringify(msg('crash saved'))});
    process.exit(42);
  `], { encoding: 'utf8' });
  assert.equal(child.status, 42, child.stderr);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  const recovered = createInbox({ push: null, journalPath: file });
  assert.deepEqual(recovered.take().messages.map((m) => m.text), ['crash saved']);
  recovered.close();
  assert.deepEqual(fs.readdirSync(`${file}.locks`), []);
});

test('SIGKILL during a host push preserves the accepted message', async (t) => {
  const file = inboxFile(t);
  const module = new URL('../plugins/claude-bridge/server/inbox.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createInbox } from ${JSON.stringify(module)};
    const inbox = createInbox({ journalPath: ${JSON.stringify(file)}, debounceMs: 1,
      push: () => { process.stdout.write('pushing'); return new Promise(() => {}); } });
    inbox.add(${JSON.stringify(msg('interrupted'))});
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((r) => child.once('exit', r));
  let output = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  await waitFor(() => output.includes('pushing'), { what: `host push (${stderr})` });
  child.kill('SIGKILL');
  await exited;
  const recovered = createInbox({ journalPath: file, push: null });
  assert.deepEqual(recovered.take().messages.map((m) => m.text), ['interrupted']);
  recovered.close();
});

test('capacity and byte limits reject incoming messages without dropping accepted ones', (t) => {
  const file = inboxFile(t);
  const inbox = createInbox({ journalPath: file, push: null, maxMessages: 1 });
  inbox.add(msg('accepted'));
  assert.throws(() => inbox.add(msg('excess')), /full/);
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['accepted']);
  inbox.close();
  const small = createInbox({ push: null, maxBytes: 512 });
  assert.throws(() => small.add({ ...msg('large'), text: 'x'.repeat(1000) }), /byte limit/);
  assert.equal(small.status().unread, 0);
  small.close();
});

test('dedup history is bounded without evicting pending messages', (t) => {
  const file = inboxFile(t);
  const inbox = createInbox({ journalPath: file, push: null, maxMessages: 2, maxReceipts: 2 });
  inbox.add(msg('old'));
  inbox.take();
  inbox.add(msg('pending'));
  inbox.add(msg('new'));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.receipts.length, 2);
  assert.equal(inbox.add(msg('pending')), false);
  inbox.close();
});

test('corrupt or inconsistent state is rejected without overwriting evidence', (t) => {
  const file = inboxFile(t);
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  for (const text of ['{"version":1,', JSON.stringify({ version: 1, messages: [msg('lost')], receipts: [] }), JSON.stringify({ version: 999, messages: [], receipts: [] })]) {
    fs.writeFileSync(file, text, { mode: 0o600 });
    assert.throws(() => createInbox({ journalPath: file }), /[Cc]orrupt|[Ii]nvalid/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(fs.readdirSync(`${file}.locks`), []);
  }
});

test('unsafe directory, symlink, hardlink and broad file permissions are rejected', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  const outside = path.join(dir, 'outside');
  fs.writeFileSync(outside, 'untouched', { mode: 0o600 });
  fs.symlinkSync(outside, file);
  assert.throws(() => createInbox({ journalPath: file }), /ELOOP|symbolic|regular file/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
  fs.unlinkSync(file);
  fs.linkSync(outside, file);
  assert.throws(() => createInbox({ journalPath: file }), /regular file/);
  fs.unlinkSync(file);
  fs.writeFileSync(file, '{}', { mode: 0o644 });
  assert.throws(() => createInbox({ journalPath: file }), /private regular/);
  fs.unlinkSync(file);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => createInbox({ journalPath: file }), /private directory/);
});

test('write failures never accept new messages or consume existing unread ones', (t) => {
  const file = inboxFile(t);
  const inbox = createInbox({ journalPath: file, push: null });
  inbox.add(msg('safe'));
  const before = fs.readFileSync(file, 'utf8');
  const outside = path.join(path.dirname(file), 'outside');
  fs.writeFileSync(outside, before, { mode: 0o600 });
  fs.unlinkSync(file);
  fs.symlinkSync(outside, file);
  assert.throws(() => inbox.add(msg('rejected')));
  assert.throws(() => inbox.take());
  assert.equal(inbox.status().unread, 1);
  assert.equal(fs.readFileSync(outside, 'utf8'), before);
  fs.unlinkSync(file);
  fs.writeFileSync(file, before, { mode: 0o600 });
  assert.deepEqual(inbox.take().messages.map((m) => m.text), ['safe']);
  inbox.close();
});

test('a failed durable completion after host acceptance never automatically resends that batch', async (t) => {
  const file = inboxFile(t);
  const pushes = [];
  let release;
  const inbox = createInbox({ journalPath: file, debounceMs: 1, push: (batch) => {
    pushes.push(batch.map((m) => m.text));
    return pushes.length === 1 ? new Promise((r) => (release = r)) : Promise.resolve();
  } });
  inbox.add(msg('host accepted'));
  await waitFor(() => release);
  const accepted = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o644); // make durable completion fail after the external host succeeded
  release();
  await waitFor(() => inbox.status().unconfirmed === 1);
  assert.equal(fs.readFileSync(file, 'utf8'), accepted);
  fs.chmodSync(file, 0o600);
  inbox.add(msg('next'));
  await waitFor(() => pushes.length === 2 && inbox.status().pushing === 0);
  assert.deepEqual(pushes, [['host accepted'], ['next']]);
  assert.equal(inbox.take().unconfirmed, 1);
  inbox.close();
});

test('a malformed FIFO snapshot fails promptly instead of blocking startup', (t) => {
  const file = inboxFile(t);
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  const result = spawnSync('mkfifo', ['-m', '600', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => createInbox({ journalPath: file }), /regular file/);
});

test('a stale lock from a reused PID is pruned without removing any live owner', (t) => {
  const file = inboxFile(t);
  fs.mkdirSync(`${file}.locks`, { recursive: true, mode: 0o700 });
  const stale = `${process.pid}-${'0'.repeat(32)}-11111111-2222-3333-4444-555555555555.lock`;
  fs.writeFileSync(path.join(`${file}.locks`, stale), '', { mode: 0o600 });
  const inbox = createInbox({ journalPath: file, push: null });
  assert.equal(fs.existsSync(path.join(`${file}.locks`, stale)), false);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  assert.throws(() => createInbox({ journalPath: file }), /already open/);
  assert.equal(fs.readdirSync(`${file}.locks`).length, 1);
  inbox.close();
});
