export const MAX_COOKIE_BYTES = 256 * 1024;

export class TelegramError extends Error {
  constructor(kind, retryAfter = 0) {
    super(`Telegram request ${kind}`);
    this.kind = kind;
    this.retryAfter = retryAfter;
  }
}

export class Telegram {
  constructor(token, { fetchImpl = fetch } = {}) {
    this.apiUrl = `https://api.telegram.org/bot${token}/`;
    this.fileUrl = `https://api.telegram.org/file/bot${token}/`;
    this.fetch = fetchImpl;
  }

  async request(method, data, { signal, timeout = 15_000 } = {}) {
    const deadline = AbortSignal.timeout(timeout);
    const responseSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let response;
    let body;
    try {
      response = await this.fetch(`${this.apiUrl}${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        signal: responseSignal,
        redirect: 'error',
      });
      body = await response.json();
    } catch {
      throw new TelegramError('uncertain');
    }
    if (response.ok && body?.ok === true && body.result !== undefined) return body.result;
    if (body?.ok !== false || response.status >= 500) throw new TelegramError('uncertain');
    if (body.error_code === 429) {
      const delay = body.parameters?.retry_after;
      throw new TelegramError('rate-limited', Number.isSafeInteger(delay) && delay > 0 ? delay : 60);
    }
    throw new TelegramError('rejected');
  }

  getMe() {
    return this.request('getMe', {});
  }

  getUpdates(offset, signal) {
    return this.request('getUpdates', {
      offset, timeout: 25, allowed_updates: ['message'],
    }, { signal, timeout: 35_000 });
  }

  sendMessage(chatId, text, { previewUrl } = {}) {
    return this.request('sendMessage', {
      chat_id: chatId,
      text,
      link_preview_options: previewUrl ? { url: previewUrl, is_disabled: false } : { is_disabled: true },
    });
  }

  deleteMessage(chatId, messageId) {
    return this.request('deleteMessage', { chat_id: chatId, message_id: messageId });
  }

  async downloadDocument(fileId, limit = MAX_COOKIE_BYTES) {
    const file = await this.request('getFile', { file_id: fileId });
    if (file.file_size > limit) throw new TelegramError('too-large');
    const parts = file.file_path?.split('/');
    if (!parts?.length || parts.some((part) => !part || part === '.' || part === '..')) {
      throw new TelegramError('invalid-file');
    }
    const filePath = parts.map(encodeURIComponent).join('/');
    let response;
    try {
      response = await this.fetch(this.fileUrl + filePath, {
        signal: AbortSignal.timeout(15_000), redirect: 'error',
      });
    } catch {
      throw new TelegramError('uncertain');
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new TelegramError('invalid-file');
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body.cancel().catch(() => {});
      throw new TelegramError('too-large');
    }

    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks, bytes);
        bytes += value.byteLength;
        if (bytes > limit) throw new TelegramError('too-large');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
}
