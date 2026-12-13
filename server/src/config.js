// Centralised configuration from environment variables.

export const config = {
  port: Number(process.env.PORT) || 8787,

  /**
   * Allowed CORS origins for browser requests to this proxy.
   * Comma-separated list, or "*" to allow any (default — the proxy serves
   * public media and carries no credentials).
   */
  corsOrigins: (process.env.CORS_ORIGINS ?? '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  /** Browser-like UA used for upstream fetches (some CDNs reject odd UAs). */
  upstreamUserAgent:
    process.env.UPSTREAM_USER_AGENT ??
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',

  /** Cache-Control (seconds) applied to proxied HLS playlists. */
  playlistCacheSeconds: Number(process.env.PLAYLIST_CACHE_SECONDS) || 2,

  /** Toggle the YouTube subsystem (search/resolve/proxy). */
  youtubeEnabled: (process.env.YOUTUBE_ENABLED ?? 'true') !== 'false',

  /**
   * Optional regional egress (http://user:pass@host:port), e.g. a Turkey IP.
   * Used automatically for broadcasters that refuse this server's own IP, and
   * for YouTube extraction + media when set.
   */
  upstreamProxy: process.env.UPSTREAM_PROXY || '',

  /**
   * Optional egress for YouTube only (http://host:port): extraction and the
   * media URLs YouTube signs for that address. Falls back to UPSTREAM_PROXY.
   * Needed when YouTube bot-walls this server's own address.
   */
  ytProxy: process.env.YT_PROXY || process.env.UPSTREAM_PROXY || '',

  /**
   * Extra YouTube exits by country: YT_PROXY_BR=http://host:port is used for
   * catalog channels marked `"region": "br"`, whose broadcasts YouTube only
   * shows inside that country. Without one, those channels use YT_PROXY and
   * only their worldwide broadcasts are visible.
   */
  ytRegionProxies: Object.fromEntries(
    Object.entries(process.env)
      .map(([name, uri]) => [/^YT_PROXY_([A-Z]{2})$/.exec(name)?.[1].toLowerCase(), uri])
      .filter(([region, uri]) => region && uri),
  ),

  /** Public base URL of this service (behind a TLS-terminating proxy). */
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),

  /** Minutes between background channel health sweeps (0 disables). */
  channelCheckMinutes: Number(process.env.CHANNEL_CHECK_MINUTES ?? 10),

  /** bgutil PO-token provider base URL for yt-dlp (optional). */
  potBaseUrl: process.env.YT_POT_BASE_URL || '',
  /** Netscape cookies.txt for yt-dlp (optional; burner account only). */
  cookiesFile: process.env.YT_COOKIES_FILE || '/app/cookies.txt',
  /** yt-dlp player clients to try, comma separated (empty = yt-dlp default). */
  ytClients: process.env.YTDLP_CLIENTS ?? '',
  /** JS runtime yt-dlp uses to solve YouTube's challenges. */
  ytJsRuntime: process.env.YTDLP_JS_RUNTIME ?? 'node',
};
