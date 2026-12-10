import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { config } from './config.js';
import { startPinnedProxy } from './egress.js';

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
 */
const pinnable = /^http:/i.test(config.ytProxy) && [4, 6].includes(config.ytProxyFamily);

/** The proxy URL YouTube traffic uses — also what yt-dlp is pointed at. */
export const youtubeProxyUrl = pinnable
  ? await startPinnedProxy(config.ytProxy, config.ytProxyFamily)
  : config.ytProxy;

const tube = youtubeProxyUrl
  ? new ProxyAgent({
      uri: youtubeProxyUrl,
      keepAliveTimeout: 30_000,
      headersTimeout: 20_000,
      bodyTimeout: 30_000,
    })
  : null;
const isYouTubeHost = (host) => /(^|\.)(googlevideo|youtube)\.com$/i.test(host);

export const youtubeEgress = !tube ? 'direct' : pinnable ? `proxy-ipv${config.ytProxyFamily}` : 'proxy';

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

  if (tube && isYouTubeHost(host)) return undiciFetch(url, { ...init, dispatcher: tube });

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
