// Testes da lógica do app (extraída do index.html). Rodar: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const js = html.match(/<script>\n\{\n([\s\S]*?)\n\}\n<\/script>/)[1];
const cut = (a, b) => { const i = js.indexOf(a), j = js.indexOf(b, i); if (i < 0 || j < 0) throw new Error('trecho não encontrado: ' + a); return js.slice(i, j); };
const code = [
  cut('function parseJSON(', 'let abortCtl'),
  cut('const nrm=', 'async function autoBrief'),
  cut('const secs=', '// ---------- versions'),
  cut('const KIND=', 'let tab='),
  cut('function toMd(', '// ---------- examples'),
].join('\n');
const ctx = { console };
vm.createContext(ctx);
vm.runInContext(code + '\n;Object.assign(globalThis,{parseJSON,normalize,S,A,closest,nrm,secs,fmt,words,clamp10,analyze,kindOf,toMd})', ctx);
const scen = (() => { const w = {}; vm.runInNewContext(readFileSync(new URL('../public/scenarios.js', import.meta.url), 'utf8'), { window: w }); return w.CENA_ATO_SCENARIOS; })();

test('parseJSON tira cercas de código e texto em volta', () => { assert.equal(ctx.parseJSON('Aqui:\n```json\n{"a":1}\n```').a, 1); });
test('parseJSON tolera vírgula sobrando', () => { assert.equal(ctx.parseJSON('{"a":[1,2,],}').a.length, 2); });
test('parseJSON sem JSON lança erro', () => { assert.throws(() => ctx.parseJSON('desculpe')); });
test('normalize converte tipos estranhos', () => {
  const r = ctx.normalize({ titulo: 5, roteiro: [{ momento: null, fala: ['a', 'b'], duracao: 3, tipo: 'SHOW' }], diagnostico: { cena: '8' }, teste: { simulavel: 'true' }, qa: 'x', preflight: 'y' });
  assert.equal(r.titulo, '5'); assert.equal(r.roteiro[0].momento, 'Bloco'); assert.equal(r.roteiro[0].fala, 'a; b'); assert.equal(r.roteiro[0].tipo, 'show');
  assert.equal(r.diagnostico.cena, 8); assert.equal(r.teste.simulavel, true); assert.deepEqual([...r.qa], []); assert.deepEqual([...r.preflight], ['y']);
});
test('normalize recusa roteiro vazio', () => { assert.throws(() => ctx.normalize({ roteiro: [] }), /sem blocos/); });
test('closest acha opções sem acento e por prefixo', () => {
  assert.equal(ctx.closest('didatico', ['Executivo e direto', 'Didático']), 'Didático');
  assert.equal(ctx.closest('hibrido', ['Ao vivo', 'Híbrido: ao vivo com trechos gravados']), 'Híbrido: ao vivo com trechos gravados');
  assert.equal(ctx.closest('english', ['Português (Brasil)', 'English']), 'English');
  assert.equal(ctx.closest('', ['a']), '');
});
test('secs e fmt convertem tempos', () => {
  assert.equal(ctx.secs('3:30'), 210); assert.equal(ctx.secs('2'), 120); assert.equal(ctx.secs(''), 0);
  assert.equal(ctx.fmt(3600), '60:00'); assert.equal(ctx.fmt(65), '1:05');
});
test('kindOf traduz os tipos para português simples', () => {
  assert.equal(ctx.kindOf('tell')[0], 'Contexto'); assert.equal(ctx.kindOf('guardrail')[0], 'Segurança'); assert.equal(ctx.kindOf('ato')[1], 'ato');
});
test('os 6 cenários de exemplo somam 60:00 e passam no scorecard', () => {
  for (const s of scen) {
    const a = ctx.analyze(s.result);
    assert.equal(ctx.fmt(a.planned), '60:00', s.id);
    assert.ok(a.max <= 76, s.id + ' monólogo ' + a.max);
    if (s.brief.mode === 'demo') assert.ok(a.sc.every(([, v]) => v), s.id + ' scorecard');
  }
});
test('analyze acusa monólogo longo sem pergunta', () => {
  const longa = 'palavra '.repeat(220);
  const a = ctx.analyze({ roteiro: [{ fala: longa, duracao: '2:00', tipo: 'show' }] });
  assert.ok(a.max > 76); assert.equal(a.flags[0], true);
});
test('toMd gera Markdown com blocos, plano B e checklist', () => {
  const md = ctx.toMd(scen.find((s) => s.id === 'p2p').result);
  assert.match(md, /^# A sexta-feira/); assert.match(md, /- Plano B:/); assert.match(md, /- \[ \] /); assert.match(md, /## Diagnóstico/);
});
