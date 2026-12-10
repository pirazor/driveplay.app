import { readFileSync } from 'node:fs';
import { config } from './config.js';
import { probeStream } from './hlsProxy.js';

/**
 * Channel catalog + background health checks.
 *
 *   GET /api/channels → { checkedAt, channels: [{ id, name, group, url, logo, status }] }
 *
 * `status` is 'up' | 'down' | 'unknown'. Broadcasters rotate tokens, retire
 * URLs and geo-fence without notice, so instead of letting a passenger tap a
 * dead tile, the app greys it out and sorts working channels first.
 */

const catalog = JSON.parse(readFileSync(new URL('./channels.json', import.meta.url), 'utf8'));
const status = new Map(); // id -> { status, reason }
let checkedAt = 0;
let sweeping = false;

async function sweep() {
  if (sweeping) return;
  sweeping = true;
  const queue = [...catalog];
  const worker = async () => {
    for (let ch = queue.shift(); ch; ch = queue.shift()) {
      let reason;
      try {
        reason = await probeStream(ch.url);
      } catch (e) {
        reason = e?.name === 'TimeoutError' ? 'timeout' : 'unreachable';
      }
      status.set(ch.id, { status: reason === 'up' ? 'up' : 'down', reason });
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  checkedAt = Date.now();
  sweeping = false;
  const down = catalog.filter((c) => status.get(c.id)?.status === 'down');
  console.log(
    `channel sweep: ${catalog.length - down.length}/${catalog.length} up` +
      (down.length ? ` — down: ${down.map((c) => `${c.id}(${status.get(c.id).reason})`).join(', ')}` : ''),
  );
}

export function startChannelMonitor() {
  if (!config.channelCheckMinutes) return;
  setTimeout(() => void sweep(), 3000);
  setInterval(() => void sweep(), config.channelCheckMinutes * 60_000).unref();
}

export function handleChannels(_req, res) {
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    checkedAt,
    channels: catalog.map((c) => ({ ...c, status: status.get(c.id)?.status ?? 'unknown' })),
  });
}
