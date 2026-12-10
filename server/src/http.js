import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { config } from './config.js';

/**
 * Shared upstream HTTP client.
 *
 * - One keep-alive connection pool for every broadcaster / googlevideo host, so
 *   a channel's segments reuse a warm TLS connection instead of handshaking per
 *   request (this is most of what makes channel start and zapping feel fast).
 * - Optional regional egress (UPSTREAM_PROXY): when a broadcaster answers
 *   401/403/451 to the server's own IP, the request is retried through the
 *   configured proxy and the host is remembered, so later requests for that
 *   host go straight through it.
 * - IPv6 egress, when the host has it. YouTube's "sign in to confirm you're not
 *   a bot" wall is keyed on the address, and a datacenter IPv4 is far more
 *   likely to be behind it than the same server's IPv6. Media URLs YouTube
 *   signs for an IPv6 address must then be fetched over IPv6 as well.
 */

const direct = new Agent({
  connections: 16,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connect: { timeout: 10_000 },
  headersTimeout: 15_000,
  bodyTimeout: 30_000,
});

const direct6 = new Agent({
  connections: 16,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connect: { timeout: 10_000, family: 6, autoSelectFamily: false },
  headersTimeout: 15_000,
  bodyTimeout: 30_000,
});

/** Set once at start-up by probeIpv6(). */
let ipv6 = false;
export const hasIpv6 = () => ipv6;

export async function probeIpv6() {
  try {
    const res = await undiciFetch('https://ipv6.google.com/generate_204', {
      dispatcher: direct6,
      signal: AbortSignal.timeout(6000),
    });
    res.body?.cancel().catch(() => {});
    ipv6 = res.status < 400;
  } catch {
    ipv6 = false;
  }
  return ipv6;
}

/** True for URLs signed for an IPv6 client address (`ip=2a02:…` or `/ip/2a02%3A…/`). */
const signedForIpv6 = (url) => /[?&/]ip[=/][0-9a-f]{1,4}(:|%3A)/i.test(url);

const regional = config.upstreamProxy
  ? new ProxyAgent({
      uri: config.upstreamProxy,
      keepAliveTimeout: 30_000,
      headersTimeout: 20_000,
      bodyTimeout: 30_000,
    })
  : null;

/** Hosts that refused the direct egress and are now routed via the proxy. */
const regionalHosts = new Set();
const GEO_STATUSES = new Set([401, 403, 451]);

export const hasRegionalEgress = Boolean(regional);

/**
 * Fetch an upstream URL. `opts.region` forces the regional proxy; otherwise it
 * is used only as an automatic fallback for geo/IP-refused hosts.
 */
export async function upstreamFetch(url, opts = {}) {
  const { region, headers = {}, signal, method = 'GET' } = opts;
  const host = new URL(url).hostname;
  const init = {
    method,
    redirect: 'follow',
    signal,
    headers: { 'User-Agent': config.upstreamUserAgent, Accept: '*/*', ...headers },
  };

  const viaProxy = regional && (region || regionalHosts.has(host));
  if (viaProxy) return undiciFetch(url, { ...init, dispatcher: regional });

  const res = await undiciFetch(url, { ...init, dispatcher: ipv6 && signedForIpv6(url) ? direct6 : direct });
  if (regional && GEO_STATUSES.has(res.status)) {
    try {
      const retry = await undiciFetch(url, { ...init, dispatcher: regional });
      if (retry.ok || retry.status === 206) {
        regionalHosts.add(host);
        res.body?.cancel().catch(() => {});
        return retry;
      }
      retry.body?.cancel().catch(() => {});
    } catch {
      /* fall through to the direct response */
    }
  }
  return res;
}

/** Abort the upstream request when the browser goes away (channel zap, seek). */
export function abortOnClose(res) {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller.signal;
}
