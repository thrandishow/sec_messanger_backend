// One ephemeral origin for Next's static export, the actual Rust HTTP endpoints and its WebSocket.
import { createServer, request } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

export async function serveExport(root: string) {
  root = resolve(root);
  const html = await readFile(resolve(root, 'index.html'), 'utf8').catch(() => '');
  if (!html.includes('/_next/static/')) throw new Error(`No exported Next build in ${root}. See test/browser/README.md.`);
  let apiPort: number | undefined;
  const sockets = new Set<Socket>();
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url!, 'http://127.0.0.1').pathname);
      if (path.startsWith('/api/') || path.startsWith('/health/')) {
        if (!apiPort) { res.writeHead(503).end(); return; }
        const upstream = request({ host: '127.0.0.1', port: apiPort, method: req.method, path: req.url, headers: req.headers }, reply => {
          res.writeHead(reply.statusCode!, reply.headers);
          reply.on('error', () => res.destroy()); reply.pipe(res);
        });
        upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        res.on('close', () => upstream.destroy()); req.pipe(upstream); return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
      const file = resolve(root, '.' + (path === '/' ? '/index.html' : path));
      if (!file.startsWith(root + sep)) { res.writeHead(404).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch { if (!res.headersSent) res.writeHead(404); res.end(); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, browser, head) => {
    if (req.url !== '/ws' || !apiPort) { browser.destroy(); return; }
    const api = connect(apiPort, '127.0.0.1');
    api.on('error', () => browser.destroy()); browser.on('error', () => api.destroy());
    api.on('close', () => browser.destroy()); browser.on('close', () => api.destroy());
    api.once('connect', () => {
      // Forward the original handshake, including the browser's real cookie, Origin and WS key.
      const headers = req.rawHeaders.flatMap((v, i, a) => i % 2 ? [] : [`${v}: ${a[i + 1]}`]);
      api.write(['GET /ws HTTP/1.1', ...headers, '', ''].join('\r\n'));
      if (head.length) api.write(head);
      browser.pipe(api).pipe(browser);
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, attach(port: number) { apiPort = port; },
    close: () => new Promise<void>((done, fail) => {
      for (const socket of sockets) socket.destroy();
      server.close(error => error ? fail(error) : done());
    }) };
}
