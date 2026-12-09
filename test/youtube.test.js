import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cookieHeader, parseCookies } from '../src/cookies.js';
import { createYouTube } from '../src/youtube.js';
import { collectHomeVideos } from '../src/youtube-feed.js';

const video = (id, fields = {}) => ({ richItemRenderer: { content: { videoRenderer: {
  videoId: id, ...fields,
} } } });
const next = (token) => ({ continuationItemRenderer: { continuationEndpoint: {
  continuationCommand: { token },
} } });
const home = (items = [], loggedOut = false) => ({
  responseContext: { mainAppWebResponseContext: { loggedOut } },
  contents: { twoColumnBrowseResultsRenderer: { tabs: [
    { tabRenderer: { content: { richGridRenderer: { contents: [video('ignored_000')] } } } },
    { tabRenderer: { selected: true, content: { richGridRenderer: { contents: items } } } },
  ] } },
});
const more = (...items) => ({
  onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: items } }],
});

function exportCookies(value, extra = '') {
  return Buffer.from(`# Netscape HTTP Cookie File\r\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\t${value}\r\n${extra}`);
}

function fakeStore(initial = {}) {
  const credentials = new Map(Object.entries(initial));
  return {
    getCredential: (method) => credentials.get(method),
    saveCredential: (method, value) => credentials.set(method, value),
  };
}

test('preserves selected Home order and excludes unplayable cards', async () => {
  const items = [
    video('regular_000'),
    { adSlotRenderer: { content: video('ignored_000') } },
    { richSectionRenderer: { content: { richShelfRenderer: { contents: [
      { shortsLockupViewModel: { contentId: 'ignored_001' } },
      video('ignored_002', { thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: 'LIVE' } }] }),
      video('ignored_003', { upcomingEventData: { startTime: '2000000000' } }),
      video('archived_00', { isLiveNow: false }),
    ] } } } },
    { richItemRenderer: { content: { lockupViewModel: {
      contentId: 'ignored_004', contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
      contentImage: { thumbnailViewModel: { overlays: [{ badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' }] } },
    } } } },
    { lockupViewModel: { contentId: 'regular_001', contentType: 'LOCKUP_CONTENT_TYPE_VIDEO' } },
    next('p2'),
  ];
  assert.deepEqual(await collectHomeVideos(home(items), async (token) => {
    assert.equal(token, 'p2');
    return more(video('regular_000'), video('regular_002'));
  }), ['regular_000', 'archived_00', 'regular_001', 'regular_002']);
});

test('limits traversal to four continuation requests and stops on repeated tokens', async () => {
  let requests = 0;
  assert.deepEqual(await collectHomeVideos(home([next('1')]), async () => {
    requests++;
    return more(next(String(requests + 1)));
  }), []);
  assert.equal(requests, 4);
  requests = 0;
  await collectHomeVideos(home([next('repeated')]), async () => {
    requests++;
    return more(next('repeated'));
  });
  assert.equal(requests, 1);
});

test('accepts HttpOnly session export and filters hosts, paths and expiration', () => {
  const extra = [
    '.example.com\tTRUE\t/\tFALSE\t0\tOUTSIDE\tunrelated',
    'youtube.com\tFALSE\t/\tTRUE\t0\tWRONGHOST\toutside',
    '.youtube.com\tTRUE\t/youtube\tTRUE\t0\tWRONGPATH\toutside',
    '.youtube.com\tTRUE\t/\tTRUE\t1\tEXPIRED\told',
    '.youtube.com\tTRUE\t/youtubei/v1/browse\tTRUE\t0\tPATH\tinside',
  ].join('\n');
  const cookies = parseCookies(exportCookies('session', extra));
  assert.equal(cookieHeader(cookies), 'PATH=inside; SAPISID=session');
  assert.equal(cookieHeader(cookies, new URL('https://www.youtube.com/')), 'SAPISID=session');
  for (const invalid of [Buffer.from('bad export'), Buffer.alloc(256 * 1024 + 1), exportCookies('bad;token')]) {
    assert.throws(() => parseCookies(invalid), { code: 'INVALID_COOKIES' });
  }
});

test('rejects signed-out cookie candidates and retains the previous credentials', async () => {
  const old = parseCookies(exportCookies('old'));
  const store = fakeStore({ cookies: old });
  const youtube = createYouTube({
    store,
    oauthEnabled: false,
    connect: async (_method, _request, cookies) => ({
      actions: { execute: async () => ({ data: home([video('regular_001')], cookieHeader(cookies) === 'SAPISID=bad') }) },
    }),
  });
  await assert.rejects(youtube.startLogin({}), { code: 'AUTH_UNAVAILABLE' });
  await assert.rejects(youtube.acceptCookies(exportCookies('bad')), { code: 'INVALID_COOKIES' });
  assert.equal(store.getCredential('cookies'), old);
  await youtube.acceptCookies(exportCookies('new'));
  assert.equal(cookieHeader(store.getCredential('cookies')), 'SAPISID=new');
  assert.deepEqual(await youtube.fetchVideos(), ['regular_001']);
  assert.deepEqual(await youtube.fetchVideos(), ['regular_001']);
});

test('pinned YouTube.js sends the authenticated web browse request', async () => {
  const store = fakeStore();
  const requests = [];
  const youtube = createYouTube({
    store,
    oauthEnabled: false,
    fetch: async (request, init) => {
      const { origin, pathname } = new URL(request.url);
      assert.equal(origin, 'https://www.youtube.com');
      assert.equal(pathname, '/youtubei/v1/browse');
      assert.match(init.headers.get('authorization'), /^SAPISIDHASH /);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.get('cookie'), 'SAPISID=mock-cookie');
      const body = JSON.parse(init.body);
      assert.equal(body.context.client.clientName, 'WEB');
      requests.push(body.browseId);
      return Response.json(home([video('regular_001')]));
    },
  });
  await youtube.acceptCookies(exportCookies('mock-cookie'));
  assert.deepEqual(await youtube.fetchVideos({ method: 'cookies' }), ['regular_001']);
  assert.deepEqual(requests, ['FEwhat_to_watch', 'FEwhat_to_watch']);
});

test('prefers OAuth, falls back on auth failure and retries transient failures', async () => {
  const store = fakeStore({
    oauth: { expiry_date: new Date(Date.now() + 300_000).toISOString() },
    cookies: parseCookies(exportCookies('backup')),
  });
  const calls = [];
  let behavior = 'good';
  const youtube = createYouTube({
    store,
    connect: async (method) => {
      calls.push(method);
      return {
        session: { signIn: async () => {} },
        actions: { execute: async () => {
          if (method === 'oauth' && behavior === 'transient') throw new TypeError('fetch failed');
          return { data: home([video('regular_001')], method === 'oauth' && behavior === 'rejected') };
        } },
      };
    },
  });
  await youtube.fetchVideos();
  assert.equal(youtube.activeMethod(), 'oauth');
  behavior = 'transient';
  await assert.rejects(youtube.fetchVideos(), { code: 'TEMPORARY' });
  behavior = 'rejected';
  await youtube.fetchVideos();
  assert.equal(youtube.activeMethod(), 'cookies');
  assert.deepEqual(calls, ['oauth', 'oauth', 'oauth', 'cookies']);
});

test('approves one device flow, persists only after Home verification and rotates refresh tokens', async () => {
  const store = fakeStore();
  const seen = [];
  const connect = async () => ({
    session: {
      oauth: {
        AUTH_SERVER_TOKEN_URL: 'https://www.youtube.com/o/oauth2/token',
        getClientID: async () => ({ client_id: 'tv', client_secret: 'tv-secret' }),
        getDeviceAndUserCode: async () => ({
          device_code: 'server-code', user_code: 'ABCD-EFGH', verification_url: 'https://google.com/device',
          expires_in: 30, interval: 1,
        }),
      },
      signIn: async ({ access_token }) => seen.push(access_token),
    },
    actions: { execute: async () => ({ data: home([video('regular_001')]) }) },
  });
  const fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.grant_type === 'refresh_token') {
      assert.equal(request.refresh_token, 'refresh-initial');
      return Response.json({ access_token: 'second', refresh_token: 'rotated', expires_in: 1800 });
    }
    assert.equal(request.code, 'server-code');
    return Response.json({ access_token: 'first', refresh_token: 'refresh-initial', expires_in: 1800 });
  };
  const youtube = createYouTube({ store, connect, fetch, sleep: async () => {} });
  await youtube.startLogin({ onCode: async (code) => {
    assert.deepEqual(code, { code: 'ABCD-EFGH', url: 'https://google.com/device' });
    await assert.rejects(youtube.startLogin({ onCode: () => {} }), { code: 'AUTH_BUSY' });
    assert.equal(store.getCredential('oauth'), undefined);
  } });
  const restarted = createYouTube({ store, connect, fetch });
  assert.deepEqual(await restarted.fetchVideos({ method: 'oauth', forceRefresh: true }), ['regular_001']);
  assert.equal(store.getCredential('oauth').refresh_token, 'rotated');
  assert.deepEqual(seen, ['first', 'second']);
});
