import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Bot } from './bot.js';
import { Store } from './store.js';
import { Telegram } from './telegram.js';
import { createYouTube } from './youtube.js';

function requireEnv(name, pattern) {
  const value = process.env[name];
  if (!value || !pattern.test(value)) throw new Error(`Missing or invalid ${name}`);
  return value;
}

const token = requireEnv('TELEGRAM_BOT_TOKEN', /^\d+:[\w-]+$/);
const ownerId = requireEnv('TELEGRAM_OWNER_ID', /^[1-9]\d*$/);
const chatId = requireEnv('TELEGRAM_CHAT_ID', /^[1-9]\d*$/);
const keyText = requireEnv('CREDENTIAL_KEY', /^[A-Za-z0-9+/]{43}=?$/);
const key = Buffer.from(keyText, 'base64');

const stateDir = resolve(process.env.STATE_DIR || './data');
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const store = new Store(resolve(stateDir, 'state.sqlite'), key);
const telegram = new Telegram(token);
const youtube = await createYouTube({
  store,
  oauthEnabled: process.env.YOUTUBE_OAUTH_ENABLED !== 'false',
});
const me = await telegram.getMe();
const bot = new Bot({
  telegram,
  youtube,
  store,
  chatId,
  ownerId,
  botUsername: me.username,
});
bot.initialize();

const controller = new AbortController();
const { signal } = controller;
const stop = () => {
  bot.stopping = true;
  controller.abort();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

async function pollTelegram() {
  let offset = Number(store.get('telegram_offset') || 0);
  while (!signal.aborted) {
    let updates;
    try {
      updates = await telegram.getUpdates(offset, signal);
    } catch (error) {
      if (signal.aborted) return;
      console.warn('Telegram polling failed. Retrying.');
      await sleep(error?.kind === 'rate-limited' ? error.retryAfter * 1_000 : 5_000, undefined, { signal });
      continue;
    }
    // A successful request confirms the earlier offset. Clear it before newly received updates,
    // since Telegram can reset update ID ordering after a week without updates.
    if (offset) {
      offset = 0;
      store.set('telegram_offset', offset);
    }
    for (const update of updates) {
      if (signal.aborted) return;
      await bot.handleUpdate(update);
      offset = Math.max(offset, update.update_id + 1);
      store.set('telegram_offset', offset);
    }
  }
}

async function pollSchedule() {
  while (!signal.aborted) {
    if (!await bot.tick()) await sleep(1_000, undefined, { signal });
  }
}

const workers = [pollTelegram(), pollSchedule()].map(async (worker) => {
  try {
    await worker;
  } catch (error) {
    if (signal.aborted && error?.name === 'AbortError') return;
    console.error('Bot worker stopped unexpectedly.');
    process.exitCode = 1;
    stop();
  }
});
await Promise.all(workers);
store.close();
process.exit(process.exitCode ?? 0);
