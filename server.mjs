// Servidor Node para qualquer hospedagem (VPS, Render, Railway, Fly, Docker).
// Uso: ANTHROPIC_API_KEY=... node server.mjs   (porta em PORT, padrão 3000)
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleGenerate, LIMITS, publicConfig } from './core/generate.mjs';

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
// CSP sem 'unsafe-inline' para scripts: só os scripts inline do index.html, pelo hash.
const inlineHashes = (() => {
  try {
    const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  } catch { return []; }
})();
// Cada script local ganha ?v=<hash do conteúdo> no index.html: navegador nunca usa versão velha do cache.
const versionedIndex = (() => {
  try {
    let html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    html = html.replace(/<script src="([a-z0-9_-]+\.js)"><\/script>/gi, (m, f) => {
      try { const h = createHash('sha256').update(readFileSync(path.join(ROOT, f))).digest('hex').slice(0, 10); return `<script src="${f}?v=${h}"></script>`; } catch { return m; }
    });
    return Buffer.from(html);
  } catch { return null; }
})();
const HTTPS = TRUST_PROXY || process.env.FORCE_HSTS === '1';
const SECURITY = {
  'content-security-policy': `default-src 'self'; script-src 'self' ${inlineHashes.join(' ')}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  ...(HTTPS ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
};
const API_HEADERS = { 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', ...(HTTPS ? { 'strict-transport-security': SECURITY['strict-transport-security'] } : {}) };
const jsonRes = (res, status, body) => { res.writeHead(status, { ...API_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
// Só aceita chamadas do próprio site: JSON obrigatório (força preflight de CORS) e Origin igual ao host.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') {
      const c = publicConfig(process.env);
      jsonRes(res, 200, { ok: true, configured: c.configured, protected: c.protected, paused: c.disabled });
      return;
    }
    if (url.pathname === '/api/generate') {
      if (req.method === 'POST' && (!sameOrigin(req) || !/^application\/json\b/i.test(String(req.headers['content-type'] || '')))) {
        jsonRes(res, 403, { error: 'Chamada não permitida.' });
        req.resume();
        return;
      }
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
      res.writeHead(r.status, { ...API_HEADERS, ...Object.fromEntries(r.headers) });
      if (r.body) for await (const chunk of r.body) res.write(chunk);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { ...API_HEADERS, allow: 'GET, HEAD' }).end(); return; }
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
    const body = rel === '/index.html' && versionedIndex ? versionedIndex : await readFile(file);
    res.end(req.method === 'HEAD' ? undefined : body);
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
  if (!process.env.ACCESS_CODE && process.env.ALLOW_PUBLIC !== '1') console.warn('AVISO: ACCESS_CODE vazio; a geração fica bloqueada até definir ACCESS_CODE (ou ALLOW_PUBLIC=1, conscientemente).');
  if (process.env.ALLOW_PUBLIC === '1' && !process.env.ACCESS_CODE) console.warn('AVISO: ALLOW_PUBLIC=1; qualquer visitante gera na sua conta. Limites por IP e teto diário continuam ativos.');
  if (TRUST_PROXY) console.log('IP do visitante lido dos cabeçalhos do proxy.');
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); });
