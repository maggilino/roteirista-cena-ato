// Testes do endpoint /api/generate com o modelo simulado. Rodar: node --test tests/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { handleGenerate } from '../core/generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4031;
const BASE = `http://localhost:${PORT}`;
let mock;
before(async () => {
  mock = spawn(process.execPath, [path.join(here, 'mock-anthropic.mjs')], { env: { ...process.env, MOCK_PORT: String(PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/__log'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
after(() => mock.kill());

const setMode = (m) => fetch(BASE + '/__mode', { method: 'POST', body: JSON.stringify({ mode: m }) });
const env = (extra = {}) => ({ ANTHROPIC_API_KEY: 'sk-teste-ficticia', ANTHROPIC_BASE_URL: BASE, RATE_LIMIT_PER_HOUR: '0', LOG_ERRORS: '0', ...extra });
const req = (body, headers = {}, method = 'POST') => new Request('http://x/api/generate', { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.' + Math.floor(Math.random() * 250), ...headers }, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
const msg = (content = 'Gere o roteiro TAREFA', extra = {}) => ({ messages: [{ role: 'user', content }], ...extra });
async function readStream(res) {
  const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  return { text: lines.filter((l) => l.t).map((l) => l.t).join(''), done: lines.find((l) => l.done), error: lines.find((l) => l.error) };
}

test('GET é recusado com 405', async () => { const r = await handleGenerate(req(null, {}, 'GET'), env()); assert.equal(r.status, 405); });
test('sem chave da API responde 503 com mensagem para o visitante', async () => { const r = await handleGenerate(req(msg()), { ...env(), ANTHROPIC_API_KEY: '' }); assert.equal(r.status, 503); const j = await r.json(); assert.equal(j.code, 'config'); assert.doesNotMatch(j.error, /ANTHROPIC/); });
test('código de acesso ausente ou errado dá 401', async () => {
  assert.equal((await handleGenerate(req(msg()), env({ ACCESS_CODE: 'horizonte-2026' }))).status, 401);
  assert.equal((await handleGenerate(req(msg(), { 'x-access-code': 'errado' }), env({ ACCESS_CODE: 'horizonte-2026' }))).status, 401);
});
test('código de acesso certo libera a geração', async () => {
  await setMode('normal');
  const r = await handleGenerate(req(msg(), { 'x-access-code': 'horizonte-2026' }), env({ ACCESS_CODE: 'horizonte-2026' }));
  assert.equal(r.status, 200);
  const s = await readStream(r);
  assert.ok(s.done && !s.done.truncated);
  assert.match(s.text, /Varejo Horizonte/);
});
test('JSON inválido no corpo dá 400', async () => { assert.equal((await handleGenerate(req('{nao e json'), env())).status, 400); });
test('ordem de mensagens inválida dá 400', async () => {
  assert.equal((await handleGenerate(req({ messages: [{ role: 'assistant', content: 'oi' }] }), env())).status, 400);
  assert.equal((await handleGenerate(req({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }), env())).status, 400);
});
test('mensagem vazia dá 400', async () => { assert.equal((await handleGenerate(req({ messages: [{ role: 'user', content: '  ' }] }), env())).status, 400); });
test('material grande demais dá 400', async () => { assert.equal((await handleGenerate(req(msg('x'.repeat(600_001))), env())).status, 400); });
test('imagem com tipo inválido dá 400', async () => { assert.equal((await handleGenerate(req(msg('a', { images: [{ media_type: 'image/svg+xml', data: 'AAAA' }] })), env())).status, 400); });
test('mais de 6 imagens dá 400', async () => { const im = { media_type: 'image/png', data: 'AAAA' }; assert.equal((await handleGenerate(req(msg('a', { images: Array(7).fill(im) })), env())).status, 400); });
test('nível de modelo inválido dá 400', async () => { assert.equal((await handleGenerate(req(msg('a', { tier: 'turbo' })), env())).status, 400); });
test('imagem válida chega ao modelo', async () => {
  await setMode('normal');
  const r = await handleGenerate(req(msg('prepara o briefing', { images: [{ media_type: 'image/png', data: 'iVBORw0KGgo=' }] })), env());
  assert.equal(r.status, 200); await readStream(r);
  const log = await (await fetch(BASE + '/__log')).json();
  assert.equal(log.at(-1).hasImage, true);
});
test('níveis usam os modelos e limites certos', async () => {
  await setMode('normal');
  for (const tier of ['quick', 'default', 'complex']) await readStream(await handleGenerate(req(msg('prepara o briefing', { tier })), env()));
  const log = await (await fetch(BASE + '/__log')).json();
  assert.deepEqual(log.slice(-3).map((l) => [l.model, l.max_tokens]), [['claude-haiku-5-5', 4000], ['claude-sonnet-5-5', 8000], ['claude-opus-5-5', 24000]]);
  assert.ok(log.every((l) => l.key === 'sk-teste-ficticia'));
});
test('resposta cortada sinaliza truncated', async () => {
  await setMode('truncated');
  const s = await readStream(await handleGenerate(req(msg()), env()));
  assert.equal(s.done.truncated, true);
});
test('continuação aceita user, assistant, user', async () => {
  await setMode('truncated');
  const r = await handleGenerate(req({ messages: [{ role: 'user', content: 'TAREFA' }, { role: 'assistant', content: 'parte 1   ' }, { role: 'user', content: 'continue' }] }), env());
  const s = await readStream(r);
  assert.equal(r.status, 200); assert.equal(s.done.truncated, false);
});
test('429 do modelo vira 429 com code rate_limited', async () => { await setMode('429'); const r = await handleGenerate(req(msg()), env()); assert.equal(r.status, 429); assert.equal((await r.json()).code, 'rate_limited'); });
test('529 do modelo vira 503', async () => { await setMode('529'); assert.equal((await handleGenerate(req(msg()), env())).status, 503); });
test('erro no meio do streaming vira linha de erro', async () => { await setMode('error_event'); const s = await readStream(await handleGenerate(req(msg()), env())); assert.ok(s.error); assert.equal(s.error.code, 'overloaded'); });
test('limite por IP bloqueia a terceira chamada com limite 2', async () => {
  await setMode('normal');
  const e = env({ RATE_LIMIT_PER_HOUR: '2' }); const h = { 'x-forwarded-for': '203.0.113.77' };
  const st = [];
  for (let i = 0; i < 3; i++) { const r = await handleGenerate(req(msg('prepara o briefing'), h), e); st.push(r.status); if (r.body) await r.text(); }
  assert.deepEqual(st, [200, 200, 429]);
});
test('modelo fora do ar dá 502', async () => { const r = await handleGenerate(req(msg()), env({ ANTHROPIC_BASE_URL: 'http://localhost:9' })); assert.equal(r.status, 502); });
