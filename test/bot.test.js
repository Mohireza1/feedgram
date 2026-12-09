import assert from 'node:assert/strict';
import test from 'node:test';
import { Bot } from '../src/bot.js';
import { Store } from '../src/store.js';
import { MAX_COOKIE_BYTES, Telegram, TelegramError } from '../src/telegram.js';

const firstVideo = 'Aa1Bb2Cc3Dd';
const secondVideo = 'Ee4Ff5Gg6Hh';
const links = [firstVideo, secondVideo].map((id) => `https://www.youtube.com/watch?v=${id}`);

function message(updateId, fields, { chatId = 42, userId = 42, type = 'private' } = {}) {
  return {
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId, type }, from: { id: userId }, ...fields },
  };
}

function fixture(t, startsAt = '2026-12-09T04:29:00Z') {
  const store = new Store(':memory:', Buffer.alloc(32, 1));
  t.after(() => store.close());
  const sent = [];
  const telegram = { sendMessage: async (chatId, text, options) => sent.push({ chatId, text, ...options }) };
  const youtube = {
    fetchVideos: async () => [firstVideo, firstVideo, 'invalid', secondVideo],
    activeMethod: () => 'oauth',
  };
  let now = Date.parse(startsAt);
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
  advance(1_100);
  assert.equal(await bot.tick(), true);
  await bot.handleUpdate(update);
  assert.equal(await bot.tick(), false);
  advance(60_000);
  assert.equal(await bot.tick(), true);
  advance(1_100);
  assert.equal(await bot.tick(), true);
  assert.deepEqual(sent, [...links, ...links].map((link) => ({ chatId: '42', text: link, previewUrl: link })));
});

test('uncertain Telegram sends are recorded and never automatically repeated', async (t) => {
  const { bot, store, telegram, sent, advance } = fixture(t);
  let sends = 0;
  await bot.handleUpdate(message(22, { text: '/now' }));
  assert.equal(await bot.tick(), true);
  advance(1_100);
  telegram.sendMessage = async () => {
    sends += 1;
    throw new TelegramError('ambiguous');
  };
  assert.equal(await bot.tick(), true);
  advance(30_000);
  assert.equal(await bot.tick(), false);
  assert.equal(sends, 1);
  assert.equal(store.lastResult()?.status, 'uncertain');
  assert.deepEqual(sent.map(({ text }) => text), [links[0]]);
});

test('a rate limit on the second link resumes after restart without repeating the first link', async (t) => {
  const { bot, store, youtube, telegram, sent, advance } = fixture(t, '2026-12-09T04:25:00Z');
  await bot.handleUpdate(message(23, { text: '/now' }));
  assert.equal(await bot.tick(), true);
  advance(1_100);
  const deliver = telegram.sendMessage;
  telegram.sendMessage = async () => {
    telegram.sendMessage = deliver;
    throw new TelegramError('rate-limited', 90);
  };
  assert.equal(await bot.tick(), true);
  const restarted = new Bot({ store, youtube, telegram, chatId: 42, ownerId: 42, clock: bot.clock });
  restarted.initialize();
  youtube.fetchVideos = () => assert.fail('Resuming delivery should use the saved feed');
  advance(89_999);
  assert.equal(await restarted.tick(), false);
  advance(1);
  assert.equal(await restarted.tick(), true);
  assert.deepEqual(sent.map(({ text }) => text), links);
  assert.equal(store.lastResult()?.status, 'sent');
});

test('rejects unauthorized and oversized uploads and recovers only the latest waiting digest', async (t) => {
  const { bot, youtube, telegram, sent, advance } = fixture(t);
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
  advance(1_100);
  assert.equal(await bot.tick(), true);
  assert.equal(await bot.tick(), false);
  assert.deepEqual(deletions, [['42', 34], ['42', 35]]);
  assert.ok(buffers.every((buffer) => buffer.every((byte) => byte === 0)));
  assert.deepEqual(sent.filter(({ previewUrl }) => previewUrl).map(({ text }) => text), links);
});

test('Telegram requests each video preview and disables previews for other messages', async () => {
  const requests = [];
  const telegram = new Telegram('fixture-token', {
    fetchImpl: async (url, request) => {
      assert.match(url, /\/sendMessage$/);
      requests.push(JSON.parse(request.body));
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  });
  await telegram.sendMessage('42', links[0], { previewUrl: links[0] });
  await telegram.sendMessage('42', 'Status');
  assert.deepEqual(requests.map(({ text, link_preview_options }) => [text, link_preview_options]), [
    [links[0], { url: links[0], is_disabled: false }],
    ['Status', { is_disabled: true }],
  ]);
});
