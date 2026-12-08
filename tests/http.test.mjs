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
const up = async (url) => { for (let i = 0; i < 60; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } } };
before(async () => {
  procs.push(spawn(process.execPath, [path.join(root, 'tests', 'mock-anthropic.mjs')], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: 'ignore' }));
  await up(`http://localhost:${MOCK}/__log`);
  procs.push(spawn(process.execPath, [path.join(root, 'server.mjs')], { env: { ...process.env, PORT: String(APP), RAILWAY_ENVIRONMENT: 'production', ANTHROPIC_API_KEY: 'sk-teste-ficticia', ANTHROPIC_BASE_URL: `http://localhost:${MOCK}`, RATE_LIMIT_PER_HOUR: '2', LOG_ERRORS: '0' }, stdio: 'ignore' }));
  await up(BASE + '/healthz');
});
after(() => procs.forEach((p) => p.kill()));

const gen = (ip) => fetch(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify({ messages: [{ role: 'user', content: 'prepara o briefing' }], tier: 'quick' }) }).then(async (r) => { await r.text(); return r.status; });

test('healthz informa configuração sem expor segredos', async () => {
  const j = await (await fetch(BASE + '/healthz')).json();
  assert.deepEqual(j, { ok: true, configured: true, protected: false });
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
    const rq = http.request(BASE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', 'x-real-ip': '198.51.100.9' } }, (res) => { res.resume(); resolve(res.statusCode); });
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
  assert.equal((await fetch(BASE + '/lib/pdf.worker.min.js')).status, 200);
  assert.equal((await fetch(BASE + '/%2e%2e/server.mjs')).status, 404);
  assert.equal((await fetch(BASE + '/api/generate')).status, 405);
});
test('código do app é revalidado e bibliotecas ficam em cache', async () => {
  for (const f of ['/', '/platform.js', '/scenarios.js']) assert.equal((await fetch(BASE + f)).headers.get('cache-control'), 'no-cache', f);
  assert.match((await fetch(BASE + '/lib/pdf.min.js')).headers.get('cache-control'), /max-age=604800/);
});
