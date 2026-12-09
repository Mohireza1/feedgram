export const MAX_COOKIE_BYTES = 256 * 1024;
const BROWSE_URL = new URL('https://www.youtube.com/youtubei/v1/browse');
const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;

function invalidCookies() {
  return Object.assign(new Error('Provide a Netscape cookies.txt export with a current YouTube session.'), {
    code: 'INVALID_COOKIES',
  });
}

function matchesPath(cookiePath, requestPath) {
  return requestPath === cookiePath ||
    (requestPath.startsWith(cookiePath) && (cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/'));
}

function matchesHost(cookie, hostname) {
  return hostname === cookie.domain || (cookie.subdomains && hostname.endsWith(`.${cookie.domain}`));
}

export function cookieHeader(cookies, url = BROWSE_URL, now = Date.now()) {
  const matched = cookies.filter((cookie) =>
    (!cookie.expires || cookie.expires * 1000 > now) &&
    (!cookie.secure || url.protocol === 'https:') &&
    matchesHost(cookie, url.hostname) &&
    matchesPath(cookie.path, url.pathname),
  );
  matched.sort((left, right) => right.path.length - left.path.length);
  return matched.map(({ name, value }) => `${name}=${value}`).join('; ');
}

export function parseCookies(buffer, now = Date.now()) {
  if (!(buffer instanceof Uint8Array) || buffer.byteLength === 0 || buffer.byteLength > MAX_COOKIE_BYTES) {
    throw invalidCookies();
  }
  let contents;
  try {
    contents = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw invalidCookies();
  }
  const cookies = [];
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.replace(/^#HttpOnly_/, '');
    if (!line || line.startsWith('#')) continue;
    const columns = line.split('\t');
    const [host, subdomains, path, secure, expiry, name, value] = columns;
    if (columns.length !== 7 || !path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path) ||
        !/^(?:TRUE|FALSE)$/.test(subdomains) || !/^(?:TRUE|FALSE)$/.test(secure) ||
        !/^\d+$/.test(expiry) || !Number.isSafeInteger(Number(expiry)) ||
        !COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value)) {
      throw invalidCookies();
    }

    const domain = host.toLowerCase().replace(/^\./, '');
    if (!['youtube.com', 'www.youtube.com'].includes(domain)) continue;
    const cookie = {
      domain, subdomains: subdomains === 'TRUE', path, secure: secure === 'TRUE', expires: Number(expiry), name, value,
    };
    if (matchesHost(cookie, BROWSE_URL.hostname) && matchesPath(path, BROWSE_URL.pathname) &&
        (!cookie.expires || cookie.expires * 1000 > now)) {
      cookies.push(cookie);
    }
  }
  if (!hasYouTubeSession(cookies, now)) throw invalidCookies();
  return cookies;
}

export function hasYouTubeSession(cookies, now = Date.now()) {
  // YouTube.js derives its web authorization header from this cookie.
  return /(?:^|; )SAPISID=[^;]+/.test(cookieHeader(cookies, BROWSE_URL, now));
}
