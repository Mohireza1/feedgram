import { setTimeout as delay } from 'node:timers/promises';
import { ClientType, Innertube, Log } from 'youtubei.js';
import { cookieHeader, hasYouTubeSession, parseCookies } from './cookies.js';
import { collectHomeVideos, extractHomePage } from './youtube-feed.js';

const YOUTUBE = 'https://www.youtube.com';
const HOME = { browseId: 'FEwhat_to_watch' };
const ERROR_TEXT = {
  AUTH_REQUIRED: 'YouTube rejected the saved session. Use /login or upload a fresh cookies.txt.',
  AUTH_UNAVAILABLE: 'Smart TV device login is unavailable. Upload cookies.txt to use the web session.',
  AUTH_BUSY: 'A device login is already in progress.',
  AUTH_EXPIRED: 'The device code expired or approval was declined. Use /login to try again.',
  INVALID_COOKIES: 'The uploaded cookies did not open a signed-in YouTube Home feed.',
  TEMPORARY: 'YouTube is temporarily unavailable.',
};

function failure(code) {
  return Object.assign(new Error(ERROR_TEXT[code]), { code });
}

function statusFrom(error) {
  return Number(error?.message?.match(/(?:status(?: code)? |: )([1-5]\d\d)\b/)?.[1]);
}

function isTemporary(error, status = statusFrom(error)) {
  return error?.code === 'TEMPORARY' || status === 408 || status === 429 || status >= 500 ||
    error instanceof TypeError || ['AbortError', 'TimeoutError', 'SyntaxError'].includes(error?.name);
}

function normalize(error, login = false) {
  if (Object.hasOwn(ERROR_TEXT, error?.code)) return error;
  const status = statusFrom(error);
  if (isTemporary(error, status)) return failure('TEMPORARY');
  if (login) return failure('AUTH_UNAVAILABLE');
  if ([400, 401, 403, 404].includes(status)) return failure('AUTH_REQUIRED');
  return failure('TEMPORARY');
}

function signedIn(data) {
  const context = data?.responseContext;
  const loggedOut = context?.mainAppWebResponseContext?.loggedOut ?? context?.loggedOut;
  if (typeof loggedOut === 'boolean') return !loggedOut;
  for (const service of context?.serviceTrackingParams ?? []) {
    const indicator = service.params?.find(({ key }) => key === 'logged_in')?.value;
    if (indicator === '1') return true;
    if (indicator === '0') return false;
  }
}

function verificationUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !['google.com', 'www.google.com'].includes(url.hostname) ||
      url.pathname !== '/device' || url.username || url.password || url.port) {
    throw failure('AUTH_UNAVAILABLE');
  }
  return url.href;
}

function timeBoundFetch(fetch, cookies, shutdownSignal) {
  return (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (cookies && headers.has('cookie')) {
      const scoped = url.origin === YOUTUBE ? cookieHeader(cookies, url) : '';
      if (scoped) headers.set('cookie', scoped);
      else {
        headers.delete('cookie');
        headers.delete('authorization');
      }
    }
    const signals = [AbortSignal.timeout(20_000)];
    for (const signal of [init.signal, shutdownSignal, input instanceof Request && input.signal]) {
      if (signal) signals.push(signal);
    }
    return fetch(input, {
      ...init,
      headers,
      signal: AbortSignal.any(signals),
      redirect: headers.has('cookie') || headers.has('authorization') ? 'error' : init.redirect,
    });
  };
}

function createClient(method, fetch, cookies) {
  return Innertube.create({
    client_type: method === 'oauth' ? ClientType.TV : ClientType.WEB,
    lang: 'en',
    timezone: 'Asia/Tehran',
    retrieve_player: false,
    retrieve_innertube_config: false,
    generate_session_locally: true,
    fetch,
    cookie: cookies && cookieHeader(cookies),
  });
}

async function exchangeToken(oauth, payload, fetch) {
  const response = await fetch(oauth.AUTH_SERVER_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
  });
  if (isTemporary(undefined, response.status)) throw failure('TEMPORARY');
  try {
    return { data: await response.json(), ok: response.ok };
  } catch (error) {
    if (!response.ok) return { data: {}, ok: false };
    throw error;
  }
}

function normalizedTokens(data, client, previous = {}) {
  const refreshToken = data.refresh_token ?? previous.refresh_token;
  if (typeof data.access_token !== 'string' || !data.access_token ||
      typeof refreshToken !== 'string' || !refreshToken || !(Number(data.expires_in) > 0)) {
    throw failure('AUTH_REQUIRED');
  }
  return {
    access_token: data.access_token,
    refresh_token: refreshToken,
    expiry_date: new Date(Date.now() + Number(data.expires_in) * 1000).toISOString(),
    client,
  };
}

async function deviceLogin(tube, onCode, fetch, sleep, signal) {
  const oauth = tube.session.oauth;
  oauth.client_id = await oauth.getClientID();
  const device = await oauth.getDeviceAndUserCode();
  if (typeof device.device_code !== 'string' || !device.device_code ||
      typeof device.user_code !== 'string' || !/^[A-Z0-9-]{4,20}$/i.test(device.user_code) ||
      !Number.isFinite(Number(device.expires_in)) || !Number.isFinite(Number(device.interval)) ||
      !(Number(device.expires_in) > 0) || !(Number(device.interval) > 0)) {
    throw failure('AUTH_UNAVAILABLE');
  }
  const deadline = Date.now() + Number(device.expires_in) * 1000;
  let interval = Number(device.interval) * 1000;
  const url = verificationUrl(device.verification_url);
  try {
    await onCode({ code: device.user_code, url });
  } catch {
    throw failure('TEMPORARY');
  }
  while (Date.now() + interval < deadline) {
    await sleep(interval, undefined, { signal });
    const { data, ok } = await exchangeToken(oauth, {
      ...oauth.client_id,
      code: device.device_code,
      grant_type: 'http://oauth.net/grant_type/device/1.0',
    }, fetch);
    if (data.error === 'authorization_pending') continue;
    if (data.error === 'slow_down') {
      interval += 5000;
      continue;
    }
    if (['access_denied', 'expired_token'].includes(data.error)) throw failure('AUTH_EXPIRED');
    if (!ok || data.error || data.error_code) throw failure('AUTH_UNAVAILABLE');
    return normalizedTokens(data, oauth.client_id);
  }
  throw failure('AUTH_EXPIRED');
}

async function refresh(tube, credentials, fetch) {
  const oauth = tube.session.oauth;
  const client = credentials.client ?? await oauth.getClientID();
  const { data, ok } = await exchangeToken(oauth, {
    ...client,
    refresh_token: credentials.refresh_token,
    grant_type: 'refresh_token',
  }, fetch);
  if (!ok || data.error || data.error_code) throw failure('AUTH_REQUIRED');
  return normalizedTokens(data, client, credentials);
}

async function openHome(tube) {
  const { data } = await tube.actions.execute('/browse', HOME);
  const auth = signedIn(data);
  if (auth === false) throw failure('AUTH_REQUIRED');
  if (!extractHomePage(data).recognized) {
    throw failure(data?.alerts?.length ? 'AUTH_REQUIRED' : 'TEMPORARY');
  }
  if (auth === undefined) {
    // Some TV responses omit the signed-in flag. Verify that the credentials
    // also open an account list through the same client's authenticated API.
    const account = await tube.actions.execute('/account/accounts_list', {});
    if (signedIn(account.data) !== true && !account.data?.contents?.some?.(
      (entry) => entry.accountSectionListRenderer?.contents?.some?.(
        (section) => section.accountItemSectionRenderer?.contents?.some?.(
          (item) => item.accountItemRenderer?.isSelected || item.accountItemRenderer?.accountName,
        ),
      ),
    )) {
      throw failure('AUTH_REQUIRED');
    }
  }
  return data;
}

export function createYouTube({
  store,
  oauthEnabled = true,
  signal,
  fetch = globalThis.fetch,
  connect = createClient,
  sleep = delay,
}) {
  // Upstream diagnostic logging can include OAuth credentials and response data.
  Log.setLevel();
  let selectedMethod;
  let loginInProgress = false;
  let oauthUnavailable = !oauthEnabled;
  let queue = Promise.resolve();

  function serialize(operation) {
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }

  async function load(method, { forceRefresh = false } = {}) {
    const credentials = await store.getCredential(method);
    if (!credentials || (method === 'cookies' && !hasYouTubeSession(credentials))) {
      throw failure('AUTH_REQUIRED');
    }
    const cookieJar = method === 'cookies' ? credentials : undefined;
    const request = timeBoundFetch(fetch, cookieJar, signal);
    const tube = await connect(method, request, cookieJar);
    if (method === 'oauth') {
      const expiry = Date.parse(credentials.expiry_date);
      const needsRefresh = forceRefresh || !Number.isFinite(expiry) || expiry < Date.now() + 90_000;
      const tokens = needsRefresh ? await refresh(tube, credentials, request) : credentials;
      if (needsRefresh) await store.saveCredential(method, tokens);
      await tube.session.signIn(tokens);
    }
    const page = await openHome(tube);
    const ids = await collectHomeVideos(page, async (token) => {
      const { data } = await tube.actions.execute('/browse', { continuation: token });
      if (signedIn(data) === false) throw failure('AUTH_REQUIRED');
      if (!extractHomePage(data).recognized) throw failure('TEMPORARY');
      return data;
    });
    selectedMethod = method;
    return ids;
  }

  return {
    activeMethod: () => selectedMethod,
    fetchVideos: ({ method, forceRefresh } = {}) => serialize(async () => {
      if (method === 'oauth' && oauthUnavailable) throw failure('AUTH_UNAVAILABLE');
      const methods = method ? [method] : oauthUnavailable ? ['cookies'] : ['oauth', 'cookies'];
      for (const candidate of methods) {
        try {
          return await load(candidate, { forceRefresh });
        } catch (error) {
          const issue = normalize(error);
          if (issue.code !== 'AUTH_REQUIRED') throw issue;
          if (selectedMethod === candidate) selectedMethod = undefined;
        }
      }
      throw failure('AUTH_REQUIRED');
    }),
    async startLogin({ onCode }) {
      if (oauthUnavailable) throw failure('AUTH_UNAVAILABLE');
      if (loginInProgress) throw failure('AUTH_BUSY');
      loginInProgress = true;
      try {
        const request = timeBoundFetch(fetch, undefined, signal);
        const tube = await connect('oauth', request);
        const tokens = await deviceLogin(tube, onCode, request, sleep, signal);
        await serialize(async () => {
          await tube.session.signIn(tokens);
          await openHome(tube);
          await store.saveCredential('oauth', tokens);
          selectedMethod = 'oauth';
        });
      } catch (error) {
        const issue = error?.code === 'AUTH_REQUIRED' ? failure('AUTH_UNAVAILABLE') : normalize(error, true);
        if (issue.code === 'AUTH_UNAVAILABLE') oauthUnavailable = true;
        throw issue;
      } finally {
        loginInProgress = false;
      }
    },
    acceptCookies: (buffer) => serialize(async () => {
      const cookies = parseCookies(buffer);
      const request = timeBoundFetch(fetch, cookies, signal);
      try {
        const tube = await connect('cookies', request, cookies);
        await openHome(tube);
        await store.saveCredential('cookies', cookies);
        selectedMethod ??= 'cookies';
      } catch (error) {
        const issue = normalize(error);
        throw issue.code === 'AUTH_REQUIRED' ? failure('INVALID_COOKIES') : issue;
      }
    }),
  };
}
