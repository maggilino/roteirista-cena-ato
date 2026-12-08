// Testes do servidor HTTP (server.mjs) como roda na hospedagem. Rodar: node --test tests/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK = 4041, APP = 3981, BASE = `http://localhost:${APP}`;
let procs = [];
const CODE = 'horizonte-2026';
const BODY = JSON.stringify({ task: 'brief', input: { formato: 'Demo de vendas (30 min)', ctx: 'Notas da Varejo Horizonte (fictício).' } });
const up = async (url) => { for (let i = 0; i < 60; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } } };
before(async () => {
  procs.push(spawn(process.execPath, [path.join(root, 'tests', 'mock-anthropic.mjs')], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: 'ignore' }));
  await up(`http://localhost:${MOCK}/__log`);
  procs.push(spawn(process.execPath, [path.join(root, 'server.mjs')], { env: { ...process.env, PORT: String(APP), RAILWAY_ENVIRONMENT: 'production', ANTHROPIC_API_KEY: 'sk-teste-ficticia', ANTHROPIC_BASE_URL: `http://localhost:${MOCK}`, ACCESS_CODE: CODE, RATE_LIMIT_PER_HOUR: '2', LOG_ERRORS: '0' }, stdio: 'ignore' }));
  await up(BASE + '/healthz');
});
after(() => procs.forEach((p) => p.kill()));

const gen = (ip, headers = {}) => fetch(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip, 'x-access-code': CODE, ...headers }, body: BODY }).then(async (r) => { await r.text(); return r.status; });

test('healthz informa configuração sem expor segredos', async () => {
  const j = await (await fetch(BASE + '/healthz')).json();
  assert.deepEqual(j, { ok: true, configured: true, protected: true, paused: false });
  assert.ok(!JSON.stringify(j).includes('sk-') && !JSON.stringify(j).includes(CODE));
});
test('limite por IP separa visitantes atrás do proxy', async () => {
  const a = [await gen('198.51.100.1'), await gen('198.51.100.1'), await gen('198.51.100.1')];
  const b = await gen('198.51.100.2');
  assert.deepEqual(a, [200, 200, 429]); assert.equal(b, 200);
});
test('corpo declarado grande demais é recusado sem ler', async () => {
  const r = await fetch(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(13 * 1024 * 1024) }, body: 'x' }).catch((e) => ({ status: 'conexão encerrada' }));
  assert.ok(r.status === 413 || r.status === 'conexão encerrada', String(r.status));
});
test('corpo grande enviado em partes é cortado com 413', async () => {
  const status = await new Promise((resolve) => {
    const rq = http.request(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', 'x-real-ip': '198.51.100.9', 'x-access-code': CODE } }, (res) => { res.resume(); resolve(res.statusCode); });
    rq.on('error', () => resolve('conexão encerrada'));
    const chunk = Buffer.alloc(1024 * 1024, 'a'); let n = 0;
    const write = () => { while (n < 14) { n++; if (!rq.write(chunk)) { rq.once('drain', write); return; } } rq.end(); };
    write();
  });
  assert.ok(status === 413 || status === 'conexão encerrada', String(status));
});
test('arquivos estáticos e cabeçalhos de segurança', async () => {
  const r = await fetch(BASE + '/');
  assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const csp = r.headers.get('content-security-policy'); const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src'));
  assert.ok(!scriptSrc.includes('unsafe-inline'), 'scripts inline só por hash'); assert.match(scriptSrc, /'sha256-/); assert.match(csp, /object-src 'none'/);
  assert.match(r.headers.get('strict-transport-security'), /max-age=31536000/); assert.equal(r.headers.get('x-frame-options'), 'DENY'); assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal((await fetch(BASE + '/lib/pdf.worker.min.js')).status, 200);
  assert.equal((await fetch(BASE + '/%2e%2e/server.mjs')).status, 404);
  assert.equal((await fetch(BASE + '/api/generate')).status, 405);
});
test('código do app é revalidado e bibliotecas ficam em cache', async () => {
  for (const f of ['/', '/platform.js', '/scenarios.js']) assert.equal((await fetch(BASE + f)).headers.get('cache-control'), 'no-cache', f);
  assert.match((await fetch(BASE + '/lib/pdf.min.js')).headers.get('cache-control'), /max-age=604800/);
});
test('chamadas de outro site ou sem JSON são recusadas (CSRF e uso como proxy)', async () => {
  assert.equal(await gen('198.51.100.20', { origin: 'https://evil.example' }), 403);
  const r = await fetch(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-real-ip': '198.51.100.21', 'x-access-code': CODE }, body: BODY });
  assert.equal(r.status, 403); await r.text();
  assert.equal(await gen('198.51.100.22', { origin: BASE }), 200);
});
test('formato antigo de prompt livre é recusado pelo servidor HTTP', async () => {
  const r = await fetch(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.30', 'x-access-code': CODE }, body: JSON.stringify({ messages: [{ role: 'user', content: 'Escreva um poema' }], tier: 'complex' }) });
  assert.equal(r.status, 409); await r.text();
});
test('o hash da CSP bate com o script inline servido (app não quebra)', async () => {
  const html = await (await fetch(BASE + '/')).text();
  const { createHash } = await import('node:crypto');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  const csp = (await fetch(BASE + '/')).headers.get('content-security-policy');
  assert.ok(inline.length >= 1); for (const h of inline) assert.ok(csp.includes(h));
});
test('scripts locais vêm com versão no endereço (cache nunca serve código velho)', async () => {
  const html = await (await fetch(BASE + '/')).text();
  for (const f of ['platform.js', 'prompts.js', 'scenarios.js']) assert.match(html, new RegExp(`<script src="${f.replace('.', '\\.')}\\?v=[0-9a-f]{10}"></script>`), f);
  const m = html.match(/platform\.js\?v=([0-9a-f]{10})/);
  const r = await fetch(BASE + '/platform.js?v=' + m[1]); assert.equal(r.status, 200); assert.match(await r.text(), /RoteiristaAPI/);
});
