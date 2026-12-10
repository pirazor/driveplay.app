import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

/**
 * Address-family pinning for a proxied egress.
 *
 * YouTube signs every stream URL for the client address that asked for it. A
 * dual-stack egress (Cloudflare WARP, most VPNs) has two — an IPv4 and an IPv6
 * one — and the proxy picks between them per connection, so nothing guarantees
 * that a URL signed for one is fetched from the same one. (With WARP the IPv6
 * address is the per-device, stable one: pin to 6.)
 *
 * This starts a loopback CONNECT proxy that resolves the target host to one
 * family itself and asks the upstream proxy to connect to that literal
 * address. Everything sent through it — yt-dlp's extraction and our own media
 * fetches — therefore leaves from the same address.
 *
 * Returns the loopback proxy URL.
 */
export async function startPinnedProxy(upstreamUri, family = 4) {
  const upstream = new URL(upstreamUri);
  const upstreamPort = Number(upstream.port) || 80;
  const auth = upstream.username
    ? `Proxy-Authorization: Basic ${Buffer.from(
        `${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`,
      ).toString('base64')}\r\n`
    : '';

  const server = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });

  server.on('connect', (req, client, head) => {
    const refuse = (status) => {
      if (!client.destroyed) client.end(`HTTP/1.1 ${status}\r\n\r\n`);
    };
    client.on('error', () => {});

    const m = /^([^:]+):(\d+)$/.exec(req.url ?? '');
    if (!m || (m[2] !== '443' && m[2] !== '80')) return refuse('403 Forbidden');
    const [, host, port] = m;

    (net.isIP(host) ? Promise.resolve({ address: host }) : dns.lookup(host, { family }))
      .then(({ address }) => {
        const target = address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
        const up = net.connect(upstreamPort, upstream.hostname);
        up.setTimeout(15_000, () => up.destroy());
        up.on('error', () => refuse('502 Bad Gateway'));
        client.on('close', () => up.destroy());
        up.on('close', () => client.destroy());

        let buffered = Buffer.alloc(0);
        const onData = (chunk) => {
          buffered = Buffer.concat([buffered, chunk]);
          const end = buffered.indexOf('\r\n\r\n');
          if (end === -1) {
            if (buffered.length > 16_384) up.destroy();
            return;
          }
          up.off('data', onData);
          if (!/^HTTP\/1\.[01] 200/.test(buffered.subarray(0, 16).toString('latin1'))) {
            refuse('502 Bad Gateway');
            up.destroy();
            return;
          }
          up.setTimeout(0);
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const rest = buffered.subarray(end + 4);
          if (rest.length) client.write(rest);
          if (head?.length) up.write(head);
          up.pipe(client);
          client.pipe(up);
        };
        up.on('data', onData);
        up.on('connect', () => {
          up.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
        });
      })
      .catch(() => refuse('502 Bad Gateway'));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  return `http://127.0.0.1:${server.address().port}`;
}
