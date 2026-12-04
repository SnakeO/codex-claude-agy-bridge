/**
 * Persist accepted messages before acknowledging them and remove them only after a
 * successful host queue or inbox read. A crash after host acceptance but before the
 * durable completion can redeliver a message; this is not an exactly-once protocol.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { openInboxStore } from './inbox-store.mjs';

const PUSH_DEBOUNCE_MS = 500;
const DEFAULT_MAX_MESSAGES = 10_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_NOTICES = 1000;
const MAX_NOTICE_BYTES = 64 * 1024;

const messageKey = (message) => JSON.stringify([message.from, message.id]);
const fingerprint = (message) => createHash('sha256').update(message.text).digest('hex');

function copyMessage(message) {
  if (!message || typeof message !== 'object' || typeof message.from !== 'string' ||
      typeof message.text !== 'string' || typeof message.id !== 'string' || !message.id ||
      message.id.length > 256 || message.from.length > 4096 || !Number.isSafeInteger(message.ts) ||
      message.ts < 0 || message.ts > 8_640_000_000_000_000 ||
      (message.fromName !== undefined && typeof message.fromName !== 'string')) {
    throw new Error('Invalid inbox message');
  }
  return { id: message.id, from: message.from, ...(message.fromName !== undefined && { fromName: message.fromName }), text: message.text, ts: message.ts };
}

/**
 * push(messages) resolves only after the host accepted them. Rejection leaves them
 * unread. enablePersistence(path) must run before accepting a message; the path is
 * immutable and exclusively locked until close(). Recovered messages use the same
 * debounce as new arrivals. maxReceipts bounds persisted duplicate suppression.
 */
export function createInbox({ push, debounceMs = PUSH_DEBOUNCE_MS, onPushError, journalPath,
  maxMessages = DEFAULT_MAX_MESSAGES, maxBytes = DEFAULT_MAX_BYTES, maxReceipts = DEFAULT_MAX_MESSAGES } = {}) {
  if (![maxMessages, maxBytes, maxReceipts].every((n) => Number.isSafeInteger(n) && n > 0) || maxReceipts < maxMessages) {
    throw new Error('Inbox limits must be positive integers; maxReceipts must cover maxMessages');
  }
  let pending = [];
  let receipts = new Map();
  const notices = [];
  let noticeBytes = 0;
  let noticeOverflow = 0;
  const waiters = new Set();
  let timer;
  let activeBatch;
  const uncertain = new Set();
  let pushedSinceRead = 0;
  let lastPushError;
  let store;
  let storagePath;
  let closed = false;
  let used = false;

  const ensureOpen = () => { if (closed) throw new Error('Inbox is closed'); };
  const wake = () => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  const snapshot = (messages = pending, seen = receipts) => ({ version: 1, messages, receipts: [...seen] });
  const persist = (messages, seen) => {
    const state = snapshot(messages, seen);
    if (Buffer.byteLength(JSON.stringify(state) + '\n') > maxBytes) throw new Error(`Inbox exceeds its ${maxBytes}-byte limit`);
    store?.save(state);
  };
  const available = () => activeBatch ? pending.filter((m) => !activeBatch.has(messageKey(m))) : pending;
  const pushable = () => pending.filter((m) => !uncertain.has(messageKey(m)));
  const schedule = () => {
    if (!closed && push && !timer && !activeBatch && !waiters.size && pushable().length) {
      timer = setTimeout(flush, debounceMs);
    }
  };
  const reportPushError = (err) => {
    lastPushError = err?.message ?? String(err);
    try { onPushError?.(lastPushError); } catch { /* diagnostics must not lose a message */ }
  };

  async function flush() {
    timer = undefined;
    if (closed || !push || activeBatch || waiters.size) return;
    const batch = pushable().map((m) => ({ ...m }));
    if (!batch.length) return;
    const batchKeys = new Set(batch.map(messageKey));
    activeBatch = batchKeys;
    let succeeded = false;
    let hostAccepted = false;
    try {
      await push(batch);
      hostAccepted = true;
      if (closed) return; // pending stays durable when shutdown interrupted delivery
      const remaining = pending.filter((m) => !batchKeys.has(messageKey(m)));
      persist(remaining, receipts);
      pending = remaining;
      pushedSinceRead += batch.length;
      lastPushError = undefined;
      succeeded = true;
    } catch (err) {
      if (!closed) {
        if (hostAccepted || err?.deliveryUncertain) {
          for (const key of batchKeys) uncertain.add(key);
        }
        reportPushError(err);
      }
    } finally {
      activeBatch = undefined;
      wake();
      // Do not loop/retry uncertain failures automatically. New messages or reads
      // can recover them; a successful batch allows the next queued batch through.
      if (succeeded || [...batchKeys].every((key) => uncertain.has(key))) schedule();
    }
  }

  const inbox = {
    enablePersistence(file) {
      ensureOpen();
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Inbox path must be absolute');
      file = path.normalize(file);
      if (storagePath) {
        if (storagePath !== file) throw new Error('Cannot rebind a durable inbox to another session');
        return;
      }
      if (used || pending.length || activeBatch) throw new Error('Enable inbox persistence before accepting messages');
      const candidate = openInboxStore(file, { maxBytes });
      try {
        if (candidate.initial !== undefined) {
          let state;
          try { state = JSON.parse(candidate.initial); } catch { throw new Error(`Corrupt inbox snapshot: ${file}`); }
          if (!state || state.version !== 1 || !Array.isArray(state.messages) || !Array.isArray(state.receipts) ||
              state.messages.length > maxMessages || state.receipts.length > maxReceipts) {
            throw new Error(`Invalid inbox snapshot: ${file}`);
          }
          const recovered = state.messages.map(copyMessage);
          const recoveredReceipts = new Map();
          for (const entry of state.receipts) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
                typeof entry[1] !== 'string' || !/^[0-9a-f]{64}$/.test(entry[1]) || recoveredReceipts.has(entry[0])) {
              throw new Error(`Invalid inbox receipts: ${file}`);
            }
            recoveredReceipts.set(...entry);
          }
          const keys = new Set();
          for (const message of recovered) {
            const key = messageKey(message);
            if (keys.has(key) || recoveredReceipts.get(key) !== fingerprint(message)) throw new Error(`Invalid inbox message receipts: ${file}`);
            keys.add(key);
          }
          pending = recovered;
          receipts = recoveredReceipts;
        } else {
          candidate.save(snapshot());
        }
        store = candidate;
        storagePath = file;
      } catch (err) {
        candidate.close();
        throw err;
      }
      schedule();
    },

    add(message) {
      ensureOpen();
      used = true;
      const accepted = copyMessage({ ...message, id: message?.id ?? randomUUID(), ts: message?.ts ?? Date.now() });
      const key = messageKey(accepted);
      const hash = fingerprint(accepted);
      if (receipts.has(key)) {
        if (receipts.get(key) !== hash) throw new Error('Message ID was already used with different content');
        return false;
      }
      if (pending.length >= maxMessages) throw new Error(`Inbox is full (${maxMessages} messages); read it before sending more`);
      const next = [...pending, accepted];
      const seen = new Map(receipts).set(key, hash);
      if (seen.size > maxReceipts) {
        const pendingKeys = new Set(next.map(messageKey));
        for (const old of seen.keys()) {
          if (!pendingKeys.has(old)) seen.delete(old);
          if (seen.size <= maxReceipts) break;
        }
      }
      persist(next, seen); // synchronous and durable before caller can acknowledge
      pending = next;
      receipts = seen;
      if (waiters.size) wake();
      else schedule();
      return true;
    },

    notice(text) {
      ensureOpen();
      const value = String(text);
      const bytes = Buffer.byteLength(value);
      if (notices.length >= MAX_NOTICES || noticeBytes + bytes > MAX_NOTICE_BYTES) {
        noticeOverflow = Math.min(Number.MAX_SAFE_INTEGER, noticeOverflow + 1);
      } else {
        notices.push(value);
        noticeBytes += bytes;
      }
      wake();
    },

    /** In-flight pushes are reserved until success/failure; reads cannot duplicate them. */
    take() {
      ensureOpen();
      const messages = available();
      const unconfirmed = messages.filter((m) => uncertain.has(messageKey(m))).length;
      if (messages.length) {
        const remaining = activeBatch ? pending.filter((m) => activeBatch.has(messageKey(m))) : [];
        persist(remaining, receipts);
        pending = remaining;
        for (const message of messages) uncertain.delete(messageKey(message));
      }
      const updates = notices.splice(0);
      if (noticeOverflow) updates.push(`${noticeOverflow} additional delivery updates exceeded inbox notice limits; their text was not retained.`);
      noticeBytes = 0;
      noticeOverflow = 0;
      const taken = { messages: messages.map((m) => ({ ...m })), notices: updates, pushedSinceRead,
        ...(activeBatch?.size && { pushing: activeBatch.size }), ...(unconfirmed && { unconfirmed }) };
      pushedSinceRead = 0;
      return taken;
    },

    async wait(seconds, signal) {
      ensureOpen();
      if (available().length === 0 && notices.length === 0 && noticeOverflow === 0 && pushedSinceRead === 0 && seconds > 0 && !signal?.aborted) {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', done);
            waiters.delete(done);
            resolve();
          };
          const timeout = setTimeout(done, seconds * 1000);
          signal?.addEventListener('abort', done, { once: true });
          waiters.add(done);
        });
      }
      if (closed) return { messages: [], notices: [], pushedSinceRead: 0 };
      if (signal?.aborted) {
        schedule(); // add() may have reserved delivery for this now-cancelled reader
        return { messages: [], notices: [], pushedSinceRead: 0 };
      }
      return this.take();
    },

    status: () => ({ unread: available().length, notices: notices.length + (noticeOverflow ? 1 : 0), waiting: waiters.size,
      pushing: activeBatch?.size ?? 0, unconfirmed: uncertain.size, lastPushError }),

    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      wake();
      store?.close();
    },
  };
  if (journalPath !== undefined) inbox.enablePersistence(journalPath);
  return inbox;
}
