// node:http transport. The body limit is enforced while reading so an oversized body is never buffered whole.
import http from 'node:http';
import { MAX_BODY } from './app.js';

export function listen(app, { port = 0, host = '127.0.0.1' } = {}) {
  const server = http.createServer((req, res) => {
    const chunks = []; let size = 0; let tooBig = false;
    const send = (out) => {
      const headers = { ...out.headers };
      if (out.body !== undefined) headers['content-type'] = 'application/json';
      res.writeHead(out.status, headers);
      res.end(out.body === undefined ? undefined : JSON.stringify(out.body));
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
      const out = await app.handle({ method: req.method, url: req.url, headers, ip: req.socket.remoteAddress, body: tooBig ? 'x'.repeat(MAX_BODY + 1) : Buffer.concat(chunks).toString('utf8') });
      send(out);
    });
  });
  return new Promise((resolve) => server.listen(port, host, () => {
    const addr = server.address();
    resolve({ server, port: addr.port, baseUrl: `http://${host}:${addr.port}/v1`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
  }));
}
