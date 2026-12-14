import { createServer } from 'node:http';
import { ingest, receiverToken, tokenMatches } from '../lib/homekit.mjs';

export function startHomeKitReceiver() {
  const bindAddr = process.env.HOMEKIT_BIND_ADDRESS;
  if (!bindAddr) return;
  receiverToken();
  const server = createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    if (req.url !== '/api/homekit' || req.method !== 'POST') return send(404, { error: 'Not found' });
    if (req.headers.origin) return send(403, { error: 'Use an Apple Home automation, not a browser' });
    if (!tokenMatches(req.headers.authorization)) return send(401, { error: 'Invalid receiver token' });
    let body = '';
    try {
      for await (const chunk of req) {
        body += chunk.toString();
        if (Buffer.byteLength(body) > 16384) {
          send(413, { error: 'Payload too large' });
          return;
        }
      }
    } catch {
      return;
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return send(400, { error: 'Invalid JSON' });
    }
    try {
      return send(200, { saved: true, readings: ingest(payload) });
    } catch (e) {
      return send(e instanceof TypeError ? 400 : 503, {
        error: e instanceof TypeError ? e.message : 'Unable to save readings',
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;

  let attempts = 0;
  let retryTimer = null;
  let closed = false;

  const listen = () => {
    if (closed) return;
    server.listen(3088, bindAddr, () => {
      attempts = 0;
      console.log(`HomeKit receiver listening on ${bindAddr}:3088`);
    });
  };

  server.on('error', (e) => {
    // At boot, the LAN interface may not have its DHCP IP yet — retry without crashing the dashboard.
    if (e.code === 'EADDRNOTAVAIL' && attempts < 12 && !closed) {
      attempts++;
      const delayMs = Math.min(10_000, attempts * 2500);
      if (attempts === 1) console.warn(`HomeKit receiver waiting for ${bindAddr} (retrying)...`);
      retryTimer = setTimeout(listen, delayMs);
      retryTimer.unref?.();
      return;
    }
    console.error('HomeKit receiver disabled:', e.code || e.message);
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    return server.listening ? origClose(cb) : (cb?.(), server);
  };

  listen();
  return server;
}
