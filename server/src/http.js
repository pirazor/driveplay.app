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
 */

const direct = new Agent({
  connections: 16,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connect: { timeout: 10_000 },
  headersTimeout: 15_000,
  bodyTimeout: 30_000,
});

const regional = config.upstreamProxy
  ? new ProxyAgent({
      uri: config.upstreamProxy,
      keepAliveTimeout: 30_000,
      headersTimeout: 20_000,
      bodyTimeout: 30_000,
    })
  : null;

/**
 * YouTube egress. Stream URLs are bound to the address that extracted them, so
 * every googlevideo/youtube request follows yt-dlp through the same proxy.
 *
 * yt-dlp is given this URL as-is and passes it on to the PO-token provider,
 * which runs in another container: it has to be an address both can reach
 * (never a loopback one).
 */
export const youtubeProxyUrl = config.ytProxy;

const tube = youtubeProxyUrl
  ? new ProxyAgent({
      uri: youtubeProxyUrl,
      keepAliveTimeout: 30_000,
      headersTimeout: 20_000,
      bodyTimeout: 30_000,
    })
  : null;
const isYouTubeHost = (host) => /(^|\.)(googlevideo|youtube)\.com$/i.test(host);

export const youtubeEgress = tube ? 'proxy' : 'direct';

/** Per-country YouTube exits (YT_PROXY_BR, …) for channels a country keeps to itself. */
const regionTubes = new Map(
  Object.entries(config.ytRegionProxies).map(([region, uri]) => [
    region,
    new ProxyAgent({ uri, keepAliveTimeout: 30_000, headersTimeout: 20_000, bodyTimeout: 30_000 }),
  ]),
);
export const youtubeRegions = [...regionTubes.keys()];
export const youtubeProxyFor = (region) => config.ytRegionProxies[region] || youtubeProxyUrl;

/**
 * A signed media URL carries the address it was signed for (`ip=…` or
 * `/ip/…/`). Extraction through a country exit records that address here, and
 * every later request for such a URL leaves through the same exit.
 */
const signedFor = new Map(); // address -> region
const signedAddress = (url) => {
  const m = /[?&/]ip[=/]([^&/]+)/.exec(url);
  try {
    return m ? decodeURIComponent(m[1]) : '';
  } catch {
    return '';
  }
};

export function rememberYouTubeExit(mediaUrl, region) {
  const address = signedAddress(mediaUrl);
  if (!address || !regionTubes.has(region)) return;
  signedFor.set(address, region);
  if (signedFor.size > 64) signedFor.delete(signedFor.keys().next().value);
}

function youtubeDispatcher(url) {
  if (signedFor.size > 0) {
    const exit = regionTubes.get(signedFor.get(signedAddress(url)));
    if (exit) return exit;
  }
  return tube;
}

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

  if (isYouTubeHost(host)) {
    const exit = youtubeDispatcher(url);
    if (exit) return undiciFetch(url, { ...init, dispatcher: exit });
  }

  const viaProxy = regional && (region || regionalHosts.has(host));
  if (viaProxy) return undiciFetch(url, { ...init, dispatcher: regional });

  const res = await undiciFetch(url, { ...init, dispatcher: direct });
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
