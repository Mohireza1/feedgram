import { currentSlot, nextSlot } from './schedule.js';
import { MAX_COOKIE_BYTES } from './telegram.js';

const authMessages = {
  AUTH_UNAVAILABLE: 'YouTube device login is unavailable. Send a cookies.txt export to connect.',
  AUTH_BUSY: 'A device login is already in progress. Use the existing code.',
  AUTH_REQUIRED: 'YouTube did not accept the credentials.',
  INVALID_COOKIES: 'The file did not contain usable YouTube cookies.',
  TEMPORARY: 'YouTube is temporarily unavailable. Try again shortly.',
};

export class Bot {
  constructor({ telegram, youtube, store, chatId, ownerId, botUsername, clock = Date.now, log = console }) {
    this.telegram = telegram;
    this.youtube = youtube;
    this.store = store;
    this.chatId = String(chatId);
    this.ownerId = String(ownerId);
    this.botUsername = botUsername?.toLowerCase();
    this.clock = clock;
    this.log = log;
    this.stopping = false;
    this.authRevision = 0;
  }

  initialize() {
    const now = this.clock();
    this.store.initialize(currentSlot(now), now);
  }

  async notify(text) {
    try {
      await this.telegram.sendMessage(this.chatId, text);
    } catch {
      this.log.warn('Telegram notification could not be confirmed.');
    }
  }

  async handleUpdate(update) {
    const message = update.message;
    if (message?.chat?.type !== 'private' || String(message.chat.id) !== this.chatId ||
        String(message.from?.id) !== this.ownerId) return;

    if (message.document) {
      await this.handleDocument(message);
      return;
    }
    const command = message.text?.trim().match(/^\/(login|now|status)(?:@([A-Za-z0-9_]+))?$/i);
    if (!command || (command[2] && command[2].toLowerCase() !== this.botUsername)) return;
    switch (command[1].toLowerCase()) {
      case 'login':
        void this.login().catch(() => this.log.error('Device login could not finish.'));
        break;
      case 'now': {
        const now = this.clock();
        const slot = currentSlot(now);
        this.store.syncSchedule(slot, now);
        this.store.enqueue(`manual:${update.update_id}`, slot, now);
        break;
      }
      case 'status': {
        const method = { oauth: 'device login', cookies: 'cookies.txt' }[this.youtube.activeMethod()];
        const result = this.store.lastResult();
        await this.notify([
          `YouTube session: ${method ?? 'authorization needed'}`,
          `Last digest: ${result ? `${result.status} (${result.detail})` : 'none yet'}`,
          `Next scheduled digest: ${nextSlot(this.clock()).slot} Asia/Tehran`,
        ].join('\n'));
        break;
      }
    }
  }

  async login() {
    let activated;
    try {
      await this.youtube.startLogin({
        onCode: async ({ url, code }) => {
          if (this.stopping) throw new Error('Shutting down');
          await this.telegram.sendMessage(this.chatId, `Open ${url} and enter this YouTube device code: ${code}`);
        },
      });
      activated = true;
    } catch (error) {
      if (!this.stopping) await this.notify(authMessages[error?.code] ?? 'YouTube device login did not complete.');
    }
    if (activated && !this.stopping) {
      this.resumeAfterLogin();
      await this.notify('YouTube device login is active.');
    }
  }

  resumeAfterLogin() {
    this.authRevision += 1;
    const now = this.clock();
    this.store.syncSchedule(currentSlot(now), now);
    this.store.markAuthenticated(now, { resume: true });
  }

  async handleDocument(message) {
    const document = message.document;
    if (document.file_name !== 'cookies.txt' || document.file_size > MAX_COOKIE_BYTES) {
      await this.notify('Send a Netscape-format file named cookies.txt, up to 256 KiB.');
      return;
    }

    let cookies;
    try {
      cookies = await this.telegram.downloadDocument(document.file_id, MAX_COOKIE_BYTES);
    } catch (error) {
      await this.notify(error?.kind === 'too-large'
        ? 'The cookies.txt file exceeds 256 KiB.'
        : 'The cookies.txt file could not be downloaded. Try sending it again.');
      return;
    }

    try {
      await this.telegram.deleteMessage(this.chatId, message.message_id);
    } catch {
      await this.notify('Telegram did not confirm deletion of your cookies.txt upload. Delete the upload from the chat.');
    }
    try {
      await this.youtube.acceptCookies(cookies);
    } catch (error) {
      await this.notify(authMessages[error?.code] ?? 'The cookies.txt upload could not be activated.');
      return;
    } finally {
      cookies.fill(0);
    }
    this.resumeAfterLogin();
    await this.notify('YouTube accepted the cookies.txt upload.');
  }

  async tick() {
    const now = this.clock();
    this.store.syncSchedule(currentSlot(now), now);
    const run = this.store.nextRun(now);
    if (!run) return false;

    const delivery = run.delivery ? JSON.parse(run.delivery) : await this.prepareDelivery(run);
    if (this.stopping) return false;
    if (delivery) await this.sendNext(run, delivery);
    return true;
  }

  async prepareDelivery(run) {
    const authRevision = this.authRevision;
    let ids;
    try {
      ids = await this.youtube.fetchVideos();
    } catch (error) {
      if (this.stopping) return;
      if (error?.code === 'AUTH_REQUIRED' || error?.code === 'AUTH_UNAVAILABLE') {
        if (authRevision !== this.authRevision) return;
        const failedAt = this.clock();
        this.store.syncSchedule(currentSlot(failedAt), failedAt);
        if (this.store.requireAuth(run.id, failedAt)) {
          await this.notify('YouTube authorization is required. Use /login or send a cookies.txt export.');
        }
      } else {
        this.retry(run, 'YouTube request failed');
      }
      return;
    }
    if (this.stopping) return;

    this.store.markAuthenticated(this.clock());
    const eligible = [...new Set(ids.filter((id) => /^[\w-]{11}$/.test(id)))].slice(0, 10);
    return { ids: eligible, index: 0 };
  }

  async sendNext(run, delivery) {
    const now = this.clock();
    this.store.syncSchedule(currentSlot(now), now);
    if (!this.store.beginSend(run.id, now, delivery)) return;

    const { ids, index } = delivery;
    const previewUrl = ids[index] && `https://www.youtube.com/watch?v=${ids[index]}`;
    const text = previewUrl ?? 'No eligible videos in your YouTube Home feed.';
    try {
      await this.telegram.sendMessage(this.chatId, text, { previewUrl });
    } catch (error) {
      if (error?.kind === 'rate-limited') {
        this.retry(run, 'Telegram rate limit', error.retryAfter * 1_000);
      } else {
        const rejected = error?.kind === 'rejected';
        const status = rejected ? 'failed' : 'uncertain';
        const reason = rejected ? 'Telegram declined the message' : 'Telegram delivery could not be confirmed';
        this.store.finish(run.id, status, this.clock(), `${reason}. ${index} links confirmed.`);
      }
      return;
    }

    const confirmedAt = this.clock();
    if (index + 1 < ids.length) {
      this.store.continueDelivery(run.id, confirmedAt, confirmedAt + 1_100, { ids, index: index + 1 });
    } else {
      const status = ids.length ? 'sent' : 'empty';
      const detail = ids.length ? `${ids.length} links` : 'No eligible videos';
      this.store.finish(run.id, status, confirmedAt, detail);
    }
  }

  retry(run, detail, minimumDelay = 0) {
    const now = this.clock();
    const delay = Math.max(minimumDelay, 60_000 * 2 ** Math.min(run.attempts, 4));
    this.store.defer(run.id, now, now + delay, detail);
  }
}
