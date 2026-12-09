import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentSlot, nextSlot } from '../src/schedule.js';
import { Store } from '../src/store.js';

const time = (value) => Date.parse(value);

test('Tehran slots cross local midnight and each eight-hour boundary', () => {
  const boundaries = [
    ['2026-12-08T20:30:00Z', '2026-12-08 16:00', '2026-12-09 00:00'],
    ['2026-12-09T04:30:00Z', '2026-12-09 00:00', '2026-12-09 08:00'],
    ['2026-12-09T12:30:00Z', '2026-12-09 08:00', '2026-12-09 16:00'],
  ];
  for (const [timestamp, before, after] of boundaries) {
    const boundary = time(timestamp);
    assert.equal(currentSlot(boundary - 1), before);
    assert.equal(currentSlot(boundary), after);
    assert.deepEqual(nextSlot(boundary - 1), { slot: after, time: boundary });
  }
});

test('restart catches up the latest slot and preserves an ambiguous manual send', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tgreadbot-state-'));
  const path = join(directory, 'state.sqlite');
  const key = randomBytes(32);
  const initial = time('2026-12-08T17:00:00Z');
  const restarted = time('2026-12-09T06:00:00Z');
  let store;
  try {
    store = new Store(path, key);
    store.initialize(currentSlot(initial), initial);
    assert.equal(store.nextRun(initial), undefined);
    store.enqueue('manual:71', currentSlot(initial), initial);
    assert.equal(store.beginSend('manual:71', initial), true);
    store.close();
    store = new Store(path, key);
    store.initialize(currentSlot(restarted), restarted);
    assert.equal(store.lastResult()?.status, 'uncertain');
    const run = store.nextRun(restarted);
    assert.equal(run.id, 'scheduled:2026-12-09 08:00');
    store.finish(run.id, 'sent', restarted, 'Sent');
    store.syncSchedule(currentSlot(restarted), restarted);
    store.enqueue('manual:71', currentSlot(restarted), restarted);
    assert.equal(store.nextRun(restarted), undefined);
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('credentials survive restart encrypted and authenticate with the original key', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tgreadbot-credentials-'));
  const path = join(directory, 'state.sqlite');
  const key = randomBytes(32);
  const credentials = { refresh_token: 'fixture-refresh-secret-95cd4ab5' };
  let store;
  try {
    store = new Store(path, key);
    store.saveCredential('oauth', credentials);
    store.close();
    assert.equal(readFileSync(path).includes(credentials.refresh_token), false);
    store = new Store(path, key);
    assert.deepEqual(store.getCredential('oauth'), credentials);
    store.close();
    store = new Store(path, randomBytes(32));
    assert.throws(() => store.getCredential('oauth'));
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
