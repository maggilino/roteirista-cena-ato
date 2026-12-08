// Testes do endpoint /api/generate com o modelo simulado. Rodar: node --test tests/
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { handleGenerate, _resetLimits } from '../core/generate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4031;
const BASE = `http://localhost:${PORT}`;
let mock;
before(async () => {
  mock = spawn(process.execPath, [path.join(here, 'mock-anthropic.mjs')], { env: { ...process.env, MOCK_PORT: String(PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/__log'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
after(() => mock.kill());
beforeEach(() => _resetLimits());

export const CODE = 'horizonte-2026';
const setMode = (m) => fetch(BASE + '/__mode', { method: 'POST', body: JSON.stringify({ mode: m }) });
const mlog = async () => (await fetch(BASE + '/__log')).json();
const env = (extra = {}) => ({ ANTHROPIC_API_KEY: 'sk-teste-ficticia', ANTHROPIC_BASE_URL: BASE, ACCESS_CODE: CODE, RATE_LIMIT_PER_HOUR: '0', DAILY_LIMIT: '0', LOG_ERRORS: '0', UPSTREAM_RETRIES: '0', RETRY_BASE_MS: '10', ...extra });
const req = (body, headers = {}, method = 'POST') => new Request('http://x/api/generate', { method, headers: { 'content-type': 'application/json', 'x-access-code': CODE, 'x-forwarded-for': '10.0.0.' + Math.floor(Math.random() * 250), ...headers }, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
const BRIEF = { acao: 'Comitê aprova piloto de 60 dias', publico: 'CIO e CFO da Varejo Horizonte', produto: 'Agente de atendimento', dores: 'fila de 38 horas', hero: 'ticket, agente, aprovação', wow: 'fila zerada', exec: 'Ao vivo', risco: 'latência', enredo: 'Desafio', tom: 'Executivo e direto', idioma: 'Português (Brasil)' };
const brief = (extra = {}) => ({ task: 'brief', input: { formato: 'Demo de vendas (30 min)', ctx: 'Notas da Varejo Horizonte (fictício).', ...extra } });
const script = (extra = {}) => ({ task: 'script', input: { formato: 'Demo de vendas (30 min)', ctx: 'Notas da Varejo Horizonte (fictício).', brief: BRIEF, ...extra } });
async function readStream(res) {
  const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  return { text: lines.filter((l) => l.t).map((l) => l.t).join(''), done: lines.find((l) => l.done), error: lines.find((l) => l.error), stages: lines.filter((l) => l.stage).map((l) => l.stage) };
}

test('GET é recusado com 405', async () => { const r = await handleGenerate(req(null, {}, 'GET'), env()); assert.equal(r.status, 405); });
test('sem chave da API responde 503 com mensagem para o visitante', async () => { const r = await handleGenerate(req(brief()), env({ ANTHROPIC_API_KEY: '' })); assert.equal(r.status, 503); const j = await r.json(); assert.equal(j.code, 'config'); assert.doesNotMatch(j.error, /ANTHROPIC/); });
test('sem código de acesso configurado a geração fica bloqueada (fail closed)', async () => {
  const r = await handleGenerate(req(brief()), env({ ACCESS_CODE: '' }));
  assert.equal(r.status, 503); assert.equal((await r.json()).code, 'config');
});
test('ALLOW_PUBLIC=1 libera sem código, de forma explícita', async () => {
  await setMode('normal');
  const r = await handleGenerate(req(brief(), { 'x-access-code': '' }), env({ ACCESS_CODE: '', ALLOW_PUBLIC: '1' }));
  assert.equal(r.status, 200); await r.text();
});
test('código de acesso ausente ou errado dá 401', async () => {
  assert.equal((await handleGenerate(req(brief(), { 'x-access-code': '' }), env())).status, 401);
  assert.equal((await handleGenerate(req(brief(), { 'x-access-code': 'errado' }), env())).status, 401);
});
test('força bruta no código: o 11º erro em 15 min bloqueia o IP, inclusive com o código certo', async () => {
  const h = { 'x-forwarded-for': '203.0.113.50' };
  const st = [];
  for (let i = 0; i < 11; i++) st.push((await handleGenerate(req(brief(), { ...h, 'x-access-code': 'chute-' + i }), env())).status);
  assert.deepEqual(st, [...Array(10).fill(401), 429]);
  const r = await handleGenerate(req(brief(), { ...h }), env());
  assert.equal(r.status, 429); assert.equal((await r.json()).code, 'locked');
  const outro = await handleGenerate(req(brief(), { 'x-forwarded-for': '203.0.113.51' }), env());
  assert.equal(outro.status, 200); await outro.text();
});
test('código certo libera o roteiro e o modelo recebe system prompt do servidor', async () => {
  await setMode('normal');
  const r = await handleGenerate(req(script()), env());
  assert.equal(r.status, 200);
  const s = await readStream(r);
  assert.ok(s.done && !s.done.truncated);
  assert.match(s.text, /Varejo Horizonte/);
  const l = (await mlog()).at(-1);
  assert.match(l.system, /Roteirista Cena \+ Ato/); assert.match(l.system, /RCA-CANARIO-7F3K/);
  assert.match(l.user, /^FRAMEWORK CENA \+ ATO/); assert.match(l.user, /<material>/);
});
test('o modelo é escolhido pelo servidor por tarefa, não pelo navegador', async () => {
  await setMode('normal');
  for (const b of [brief(), script(), { task: 'repair', input: { text: '{"a":1' } }]) await readStream(await handleGenerate(req(b), env()));
  const log = await mlog();
  assert.deepEqual(log.slice(-3).map((l) => [l.model, l.max_tokens]), [['claude-sonnet-5-5', 8000], ['claude-opus-5-5', 16000], ['claude-sonnet-5-5', 8000]]);
  assert.ok(log.every((l) => l.key === 'sk-teste-ficticia'));
  assert.equal((await handleGenerate(req({ ...brief(), tier: 'complex' }), env())).status, 400, 'campo tier não é aceito');
});
test('JSON inválido no corpo dá 400', async () => { assert.equal((await handleGenerate(req('{nao e json'), env())).status, 400); });
test('tarefa desconhecida dá 400', async () => { assert.equal((await handleGenerate(req({ task: 'chat', input: { formato: 'Demo de vendas (30 min)', ctx: 'oi' } }), env())).status, 400); });
test('formato fora da lista dá 400', async () => { assert.equal((await handleGenerate(req(brief({ formato: 'Poema livre' })), env())).status, 400); });
test('sem material dá 400', async () => { assert.equal((await handleGenerate(req(brief({ ctx: '   ' })), env())).status, 400); });
test('material grande demais dá 400', async () => { assert.equal((await handleGenerate(req(brief({ ctx: 'x'.repeat(100_001) })), env())).status, 400); });
test('briefing com campo extra ou opção fora da lista dá 400', async () => {
  assert.equal((await handleGenerate(req(script({ brief: { ...BRIEF, sistema: 'x' } })), env())).status, 400);
  assert.equal((await handleGenerate(req(script({ brief: { ...BRIEF, tom: 'Hacker' } })), env())).status, 400);
});
test('imagem com tipo inválido dá 400', async () => { assert.equal((await handleGenerate(req({ ...brief(), images: [{ media_type: 'image/svg+xml', data: 'AAAA' }] }), env())).status, 400); });
test('mais de 6 imagens dá 400', async () => { const im = { media_type: 'image/png', data: 'AAAA' }; assert.equal((await handleGenerate(req({ ...brief(), images: Array(7).fill(im) }), env())).status, 400); });
test('imagem válida chega ao modelo', async () => {
  await setMode('normal');
  const r = await handleGenerate(req({ ...brief({ imageNames: ['tela.png'] }), images: [{ media_type: 'image/png', data: 'iVBORw0KGgo=' }] }), env());
  assert.equal(r.status, 200); await readStream(r);
  assert.equal((await mlog()).at(-1).hasImage, true);
});
test('resposta longa: o servidor continua sozinho e sinaliza a etapa', async () => {
  await setMode('truncated');
  const s = await readStream(await handleGenerate(req(script()), env()));
  assert.equal(s.done.truncated, false); assert.deepEqual(s.stages, ['write', 'more']);
  JSON.parse(s.text);
  const log = await mlog();
  assert.equal(log.at(-1).roles, 'user,assistant,user');
});
test('429 do modelo, depois das tentativas, vira erro rate_limited', async () => { await setMode('429'); const s = await readStream(await handleGenerate(req(script()), env())); assert.equal(s.error.code, 'rate_limited'); assert.match(s.error.error, /Espere/); });
test('529 do modelo vira erro overloaded', async () => { await setMode('529'); const s = await readStream(await handleGenerate(req(script()), env())); assert.equal(s.error.code, 'overloaded'); });
test('429 passageiro: o servidor espera e tenta de novo sozinho', async () => {
  await setMode('429x2');
  const s = await readStream(await handleGenerate(req(script()), env({ UPSTREAM_RETRIES: '4' })));
  assert.ok(s.done, JSON.stringify(s.error)); assert.ok(s.stages.includes('queue')); JSON.parse(s.text.replace(/```(json)?/g, ''));
});
test('10 usuários ao mesmo tempo: no máximo N chamadas simultâneas ao modelo, todos terminam', async () => {
  await setMode('busy');
  const e = env({ CONCURRENCY_COMPLEX: '3' });
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => handleGenerate(req(script(), { 'x-forwarded-for': '192.0.2.' + i }), e).then(readStream)));
  const stats = await (await fetch(BASE + '/__stats')).json();
  assert.ok(stats.maxActive <= 3, 'simultâneas no modelo: ' + stats.maxActive);
  assert.equal(rs.filter((s) => s.done).length, 10);
  assert.ok(rs.filter((s) => s.stages.includes('queue')).length >= 7, 'quem esperou viu "na fila"');
});
test('fila longa demais devolve erro busy em vez de travar', async () => {
  await setMode('busy');
  const e = env({ CONCURRENCY_COMPLEX: '1', QUEUE_TIMEOUT_MS: '200' });
  const rs = await Promise.all([0, 1].map((i) => handleGenerate(req(script(), { 'x-forwarded-for': '192.0.2.9' + i }), e).then(readStream)));
  assert.equal(rs.filter((s) => s.done).length, 1); assert.equal(rs.find((s) => s.error).error.code, 'busy');
});
test('erro no meio do streaming vira linha de erro', async () => { await setMode('error_event'); const s = await readStream(await handleGenerate(req(script()), env())); assert.ok(s.error); assert.equal(s.error.code, 'overloaded'); });
test('limite por IP bloqueia a terceira chamada com limite 2', async () => {
  await setMode('normal');
  const e = env({ RATE_LIMIT_PER_HOUR: '2' }); const h = { 'x-forwarded-for': '203.0.113.77' };
  const st = [];
  for (let i = 0; i < 3; i++) { const r = await handleGenerate(req(brief(), h), e); st.push(r.status); if (r.body) await r.text(); }
  assert.deepEqual(st, [200, 200, 429]);
});
test('teto diário do site vale para todos os IPs', async () => {
  await setMode('normal');
  const e = env({ DAILY_LIMIT: '2' }); const st = [];
  for (let i = 0; i < 3; i++) { const r = await handleGenerate(req(brief(), { 'x-forwarded-for': '198.18.0.' + i }), e); st.push(r.status); if (r.body) await r.text(); }
  assert.deepEqual(st, [200, 200, 429]);
});
test('kill switch pausa a geração', async () => {
  const r = await handleGenerate(req(brief()), env({ GENERATION_DISABLED: '1' }));
  assert.equal(r.status, 503); assert.equal((await r.json()).code, 'disabled');
});
test('modelo fora do ar vira erro de rede', async () => { const s = await readStream(await handleGenerate(req(brief()), env({ ANTHROPIC_BASE_URL: 'http://localhost:9' }))); assert.equal(s.error.code, 'network'); });
test('recusa do próprio modelo vira erro claro, sem texto parcial', async () => {
  await setMode('refusal');
  const s = await readStream(await handleGenerate(req(script()), env()));
  assert.equal(s.text, ''); assert.ok(!s.done); assert.equal(s.error.code, 'refused'); assert.match(s.error.error, /recusou este pedido por segurança/);
});
test('página desatualizada (formato antigo) recebe pedido para recarregar', async () => {
  const r = await handleGenerate(req({ messages: [{ role: 'user', content: 'x' }], images: [], tier: 'default' }), env());
  assert.equal(r.status, 409); const j = await r.json(); assert.equal(j.code, 'outdated'); assert.match(j.error, /Recarregue a página/);
});
