import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { HttpError } from './security.js';
import { hasRegionalEgress, youtubeEgress, youtubeRegions } from './http.js';
import { handleHlsProxy } from './hlsProxy.js';
import { handleChannels, startChannelMonitor } from './channels.js';
import { handleSearch, handleSuggest, handleResolve, handleChannel, handleLive, handleMediaProxy } from './youtube.js';

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.set('etag', false);

app.use(
  cors({
    origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
    methods: ['GET', 'HEAD', 'OPTIONS'],
    // The in-page demuxer reads these to do ranged media requests.
    exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type'],
    maxAge: 86400,
  }),
);

/** Wrap async handlers so thrown HttpErrors become clean responses. */
const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    if (err?.name === 'AbortError') return void res.destroy();
    const status = err instanceof HttpError ? err.status : 502;
    if (!res.headersSent) res.status(status).json({ error: err.message ?? 'Upstream error' });
    else res.destroy();
  });

app.get('/health', (_req, res) =>
  res.json({
    ok: true,
    youtube: config.youtubeEnabled,
    youtubeEgress,
    youtubeRegions,
    regionalEgress: hasRegionalEgress,
    version: 8,
    // The commit of `main` this is running (set by deploy/supervise.sh).
    commit: process.env.RELEASE_REV?.slice(0, 7) ?? null,
  }),
);

// Live TV: catalog with health, and the HLS proxy.
app.get('/api/channels', handleChannels);
app.get('/api/track/proxy', wrap(handleHlsProxy));

// YouTube.
if (config.youtubeEnabled) {
  app.get('/api/youtube/search', wrap(handleSearch));
  app.get('/api/youtube/suggest', wrap(handleSuggest));
  app.get('/api/youtube/resolve', wrap(handleResolve));
  app.get('/api/youtube/channel', wrap(handleChannel));
  app.get('/api/youtube/live', wrap(handleLive));
  app.get('/api/youtube/proxy', wrap(handleMediaProxy));
} else {
  const disabled = (_req, res) => res.status(503).json({ error: 'YouTube subsystem disabled' });
  app.get('/api/youtube/*', disabled);
}

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(config.port, () => {
  console.log(
    `media-proxy listening on :${config.port} (youtube=${config.youtubeEnabled}, regionalEgress=${hasRegionalEgress})`,
  );
  startChannelMonitor();
});
