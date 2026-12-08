// Servidor Node para qualquer hospedagem (VPS, Render, Railway, Fly, Docker).
// Uso: ANTHROPIC_API_KEY=... node server.mjs   (porta em PORT, padrão 3000)
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleGenerate, LIMITS } from './core/generate.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = Number(process.env.PORT || 3000);
// Atrás de um proxy confiável (Railway, Render, Fly, nginx), o IP do visitante vem nos cabeçalhos.
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || !!process.env.RAILWAY_ENVIRONMENT || !!process.env.RENDER || !!process.env.FLY_APP_NAME;
const clientIp = (req) => {
  if (TRUST_PROXY) {
    const real = req.headers['x-real-ip'];
    if (real) return String(real).trim();
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (fwd.length) return fwd[fwd.length - 1];
  }
  return req.socket.remoteAddress || 'local';
};
// Corta o corpo do pedido assim que passa do limite, sem carregar tudo na memória.
function limitedBody(req, max) {
  let size = 0;
  return new ReadableStream({
    start(controller) {
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > max) { controller.error(Object.assign(new Error('too large'), { tooLarge: true })); req.destroy(); return; }
        controller.enqueue(new Uint8Array(chunk));
      });
      req.on('end', () => { try { controller.close(); } catch {} });
      req.on('error', (e) => { try { controller.error(e); } catch {} });
    },
  });
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const SECURITY = {
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, configured: !!process.env.ANTHROPIC_API_KEY, protected: !!process.env.ACCESS_CODE }));
      return;
    }
    if (url.pathname === '/api/generate') {
      if (Number(req.headers['content-length'] || 0) > LIMITS.MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
        res.end(JSON.stringify({ error: 'Pedido grande demais.' }));
        req.destroy();
        return;
      }
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      headers.set('x-forwarded-for', clientIp(req));
      const request = new Request(`http://localhost${req.url}`, {
        method: req.method, headers, signal: ac.signal,
        body: req.method === 'POST' ? limitedBody(req, LIMITS.MAX_BODY_BYTES) : undefined, duplex: 'half',
      });
      const r = await handleGenerate(request, process.env);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      if (r.body) for await (const chunk of r.body) res.write(chunk);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(ROOT, path.normalize(rel));
    if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403).end(); return; }
    let s;
    try { s = await stat(file); } catch { s = null; }
    if (!s || !s.isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Não encontrado'); return; }
    const ext = path.extname(file);
    res.writeHead(200, {
      ...SECURITY,
      'content-type': TYPES[ext] || 'application/octet-stream',
      'cache-control': rel.startsWith('/lib/') ? 'public, max-age=604800' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : await readFile(file));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Erro interno');
  }
});
server.requestTimeout = 0; // a resposta em streaming pode levar vários minutos
server.headersTimeout = 60_000;
server.listen(PORT, () => {
  console.log(`Roteirista Cena + Ato em http://localhost:${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY) console.warn('AVISO: ANTHROPIC_API_KEY não configurada; o app abre mas não gera roteiros.');
  if (!process.env.ACCESS_CODE) console.warn('AVISO: ACCESS_CODE vazio; qualquer visitante pode gerar roteiros na sua conta.');
  if (TRUST_PROXY) console.log('IP do visitante lido dos cabeçalhos do proxy.');
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); });
