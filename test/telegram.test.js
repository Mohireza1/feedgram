import assert from 'node:assert/strict';
import test from 'node:test';
import { Telegram } from '../src/telegram.js';

test('Telegram downloads reject files that exceed the cap even without a size header', async () => {
  let downloadCancelled = false;
  const telegram = new Telegram('123:token', {
    fetchImpl: async (url) => {
      if (url.endsWith('/getFile')) {
        return Response.json({ ok: true, result: { file_path: 'documents/file.txt' } });
      }
      assert.equal(url, 'https://api.telegram.org/file/bot123:token/documents/file.txt');
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(20)); },
        cancel() { downloadCancelled = true; },
      }));
    },
  });

  await assert.rejects(telegram.downloadDocument('abc', 10), { kind: 'too-large' });
  assert.equal(downloadCancelled, true);
});

test('Telegram exposes rate-limit retry timing while treating server failures as uncertain', async () => {
  const rateLimited = new Telegram('123:token', {
    fetchImpl: async () => Response.json({
      ok: false, error_code: 429, parameters: { retry_after: 12 },
    }, { status: 429 }),
  });
  const serverFailure = new Telegram('123:token', {
    fetchImpl: async () => Response.json({ ok: false, error_code: 502 }, { status: 502 }),
  });

  await assert.rejects(rateLimited.sendMessage('42', 'links'), { kind: 'rate-limited', retryAfter: 12 });
  await assert.rejects(serverFailure.sendMessage('42', 'links'), { kind: 'uncertain' });
});
