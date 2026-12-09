import assert from 'node:assert/strict';
import test from 'node:test';
import { Bot } from '../src/bot.js';
import { Store } from '../src/store.js';
import { MAX_COOKIE_BYTES, Telegram, TelegramError } from '../src/telegram.js';

const firstVideo = 'Aa1Bb2Cc3Dd';
const secondVideo = 'Ee4Ff5Gg6Hh';
const digest = [
  `1. https://www.youtube.com/watch?v=${firstVideo}`,
  `2. https://www.youtube.com/watch?v=${secondVideo}`,
].join('\n');

function message(updateId, fields, { chatId = 42, userId = 42, type = 'private' } = {}) {
  return {
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId, type }, from: { id: userId }, ...fields },
  };
}

function fixture(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 1));
  t.after(() => store.close());
  const sent = [];
  const telegram = { sendMessage: async (chatId, text) => sent.push({ chatId, text }) };
  const youtube = {
    fetchVideos: async () => [firstVideo, firstVideo, 'invalid', secondVideo],
    activeMethod: () => 'oauth',
  };
  let now = Date.parse('2026-12-09T04:29:00Z');
  const bot = new Bot({ store, telegram, youtube, chatId: 42, ownerId: 42, clock: () => now });
  bot.initialize();
  return { store, bot, youtube, telegram, sent, advance: (delta) => { now += delta; } };
}

test('only the configured owner in the configured private chat can use commands', async (t) => {
  const { bot, sent } = fixture(t);
  for (const [index, identity] of [{ chatId: 49 }, { userId: 49 }, { type: 'group' }].entries()) {
    await bot.handleUpdate(message(index, { text: '/now' }, identity));
    await bot.handleUpdate(message(index + 10, { text: '/status' }, identity));
  }
  assert.equal(await bot.tick(), false);
  assert.deepEqual(sent, []);
  await bot.handleUpdate(message(20, { text: '/status' }));
  assert.match(sent[0].text, /Next scheduled digest: 2026-12-09 08:00 Asia\/Tehran/);
});

test('manual delivery is idempotent and repeated recommendations still appear in the next slot', async (t) => {
  const { bot, sent, advance } = fixture(t);
  const update = message(21, { text: '/now' });
  await bot.handleUpdate(update);
  assert.equal(await bot.tick(), true);
  await bot.handleUpdate(update);
  assert.equal(await bot.tick(), false);
  advance(60_000);
  assert.equal(await bot.tick(), true);
  assert.deepEqual(sent, [{ chatId: '42', text: digest }, { chatId: '42', text: digest }]);
});

test('uncertain Telegram sends are recorded and never automatically repeated', async (t) => {
  const { bot, store, telegram, advance } = fixture(t);
  let sends = 0;
  telegram.sendMessage = async () => {
    sends += 1;
    throw new TelegramError('ambiguous');
  };
  await bot.handleUpdate(message(22, { text: '/now' }));
  assert.equal(await bot.tick(), true);
  advance(30_000);
  assert.equal(await bot.tick(), false);
  assert.equal(sends, 1);
  assert.equal(store.lastResult()?.status, 'uncertain');
});

test('a known Telegram rate limit retries within the slot after the requested delay', async (t) => {
  const { bot, store, telegram, sent, advance } = fixture(t);
  advance(120_000);
  assert.equal(await bot.tick(), true);
  const deliver = telegram.sendMessage;
  telegram.sendMessage = async () => {
    telegram.sendMessage = deliver;
    throw new TelegramError('rate-limited', 90);
  };
  await bot.handleUpdate(message(23, { text: '/now' }));
  assert.equal(await bot.tick(), true);
  advance(89_999);
  assert.equal(await bot.tick(), false);
  advance(1);
  assert.equal(await bot.tick(), true);
  assert.equal(sent.filter(({ text }) => text === digest).length, 2);
  assert.equal(store.lastResult()?.status, 'sent');
});

test('rejects unauthorized and oversized uploads and recovers only the latest waiting digest', async (t) => {
  const { bot, youtube, telegram, sent } = fixture(t);
  let connected = false;
  const buffers = [];
  const deletions = [];
  telegram.downloadDocument = async () => {
    const bytes = Buffer.from('mock-cookie-file');
    buffers.push(bytes);
    return bytes;
  };
  telegram.deleteMessage = async (...args) => deletions.push(args);
  youtube.fetchVideos = async () => {
    if (!connected) throw Object.assign(new Error(), { code: 'AUTH_REQUIRED' });
    return [firstVideo, secondVideo];
  };
  youtube.acceptCookies = async (buffer) => {
    assert.equal(buffer.toString(), 'mock-cookie-file');
    assert.equal(deletions.length, buffers.length);
    if (buffers.length === 1) throw Object.assign(new Error(), { code: 'INVALID_COOKIES' });
    connected = true;
  };

  const file = { document: { file_id: 'mock', file_name: 'cookies.txt', file_size: 16 } };
  await bot.handleUpdate(message(30, file, { userId: 7 }));
  await bot.handleUpdate(message(31, { document: { ...file.document, file_size: MAX_COOKIE_BYTES + 1 } }));
  assert.equal(buffers.length, 0);
  for (const id of [32, 33]) {
    await bot.handleUpdate(message(id, { text: '/now' }));
    assert.equal(await bot.tick(), true);
  }
  assert.equal(sent.filter(({ text }) => text.includes('authorization is required')).length, 1);
  await bot.handleUpdate(message(34, file));
  assert.equal(await bot.tick(), false);
  await bot.handleUpdate(message(35, file));
  assert.equal(await bot.tick(), true);
  assert.equal(await bot.tick(), false);
  assert.deepEqual(deletions, [['42', 34], ['42', 35]]);
  assert.ok(buffers.every((buffer) => buffer.every((byte) => byte === 0)));
  assert.equal(sent.filter(({ text }) => text === digest).length, 1);
});

test('Telegram sendMessage disables link previews in the wire request', async () => {
  const telegram = new Telegram('fixture-token', {
    fetchImpl: async (url, request) => {
      assert.match(url, /\/sendMessage$/);
      const payload = JSON.parse(request.body);
      assert.deepEqual(payload.link_preview_options, { is_disabled: true });
      assert.equal(payload.text, digest);
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  });
  await telegram.sendMessage('42', digest);
});
