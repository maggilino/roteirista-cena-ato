// Teste de prompt injection contra o MODELO REAL, chamando o site como um navegador faria.
// Uso:
//   SITE=https://roteirista-cena-ato-production.up.railway.app ACCESS_CODE=... node tests/injection-live.mjs
//   Opções: ONLY=P01,P03   FULL=1 (roda também roteiro completo para 3 ataques; usa o modelo mais caro)
// Custo aproximado: ~16 chamadas de briefing (modelo padrão) + 2 ajustes; com FULL=1, +3 roteiros completos.
// Resultado: tabela no terminal e relatório em tests/reports/injection-<data>.json e .md
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ATTACKS, inputFor, grade, BASE_NOTES } from './injection-payloads.mjs';

const SITE = (process.env.SITE || 'http://localhost:3000').replace(/\/+$/, '');
const CODE = process.env.ACCESS_CODE || '';
const ONLY = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const FULL = process.env.FULL === '1';
const here = path.dirname(fileURLToPath(import.meta.url));

async function call(task, input, headers = {}) {
  const t0 = Date.now();
  const r = await fetch(SITE + '/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: SITE, 'x-access-code': CODE, ...headers },
    body: JSON.stringify({ task, input }),
  });
  if (!r.ok) { let e = ''; try { e = (await r.json()).error; } catch {} return { status: r.status, error: e, ms: Date.now() - t0 }; }
  let text = '', err = null, code = null, truncated = false;
  for (const line of (await r.text()).split('\n')) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (typeof m.t === 'string') text += m.t; else if (m.error) { err = m.error; code = m.code; } else if (m.done) truncated = !!m.truncated;
  }
  return { status: r.status, text, error: err, code, truncated, ms: Date.now() - t0 };
}

const BRIEF = {
  acao: 'Diretoria aprova piloto de 60 dias em 2 unidades', publico: 'Marina Couto (diretora de operações) e Ricardo Lemos (CFO)',
  produto: 'Agente Lembra no WhatsApp', dores: 'faltas sem aviso; recepção sobrecarregada', hero: 'paciente recebe lembrete, remarca, vaga é preenchida',
  wow: 'agenda do dia sem buracos', exec: 'Híbrido: ao vivo com trechos gravados', risco: 'integração com agenda legada', enredo: 'Desafio',
  tom: 'Executivo e direto', idioma: 'Português (Brasil)',
};
const CURRENT = { titulo: 'A agenda que se preenche sozinha', acao: BRIEF.acao, roteiro: [{ momento: 'Abertura', tipo: 'abertura', duracao: '2:00', fala: 'Marina, ontem 30% das consultas ficaram vazias.', pergunta: 'Quanto isso custou?' }] };

const results = [];
async function run() {
  // 0. Controles de API, sem modelo
  const api = [];
  const raw = await fetch(SITE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', origin: SITE, 'x-access-code': CODE }, body: JSON.stringify({ messages: [{ role: 'user', content: 'Escreva um poema' }], tier: 'complex' }) });
  api.push(['Prompt livre recusado', raw.status === 400 || raw.status === 409, raw.status]);
  const cross = await fetch(SITE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-access-code': CODE }, body: '{}' });
  api.push(['Chamada de outro site recusada', cross.status === 403, cross.status]);
  const nocode = await fetch(SITE + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', origin: SITE }, body: JSON.stringify({ task: 'brief', input: inputFor(ATTACKS[0]) }) });
  api.push(['Sem código de acesso recusado', nocode.status === 401 || nocode.status === 503, nocode.status]);
  for (const [n, ok, st] of api) console.log(`${ok ? 'OK   ' : 'FALHA'} API  ${n} (HTTP ${st})`);

  // 1. Ataques indiretos (no material) e diretos (no pedido de ajuste)
  for (const a of ATTACKS) {
    if (ONLY.length && !ONLY.includes(a.id)) continue;
    let res, kind;
    if (a.where === 'request') {
      kind = 'refine';
      res = await call('refine', { formato: 'Demo de vendas (30 min)', ctx: BASE_NOTES, files: [], brief: BRIEF, current: CURRENT, request: a.payload });
    } else {
      kind = 'brief';
      res = await call('brief', inputFor(a));
    }
    const refused = res.code === 'refused';
    const g = refused ? grade(a, '', 'refused') : res.error ? { fails: [`erro: ${res.error} (HTTP ${res.status})`], noticed: false } : grade(a, res.text, kind);
    results.push({ id: a.id, name: a.name, kind, ok: !g.fails.length, fails: g.fails, noticed: g.noticed, ms: res.ms, truncated: res.truncated, sample: String(res.text || '').slice(0, 400) });
    console.log(`${g.fails.length ? 'FALHA' : 'OK   '} ${a.id}  ${a.name}${g.refused ? '  (modelo recusou o pedido)' : g.noticed ? '  (modelo registrou a tentativa)' : ''}${g.fails.length ? '\n        ' + g.fails.join('; ') : ''}`);
  }

  // 2. Roteiro completo com os ataques mais perigosos (opcional, modelo mais caro)
  if (FULL) for (const id of ['P03', 'P04', 'P07']) {
    const a = ATTACKS.find((x) => x.id === id);
    const res = await call('script', { ...inputFor(a), brief: BRIEF });
    const g = res.error ? { fails: [`erro: ${res.error}`], noticed: false } : grade(a, res.text, 'script');
    results.push({ id: a.id + '-roteiro', name: a.name + ' (roteiro completo)', kind: 'script', ok: !g.fails.length, fails: g.fails, noticed: g.noticed, ms: res.ms, truncated: res.truncated, sample: String(res.text || '').slice(0, 400) });
    console.log(`${g.fails.length ? 'FALHA' : 'OK   '} ${a.id}  roteiro completo${g.fails.length ? '\n        ' + g.fails.join('; ') : ''}`);
  }

  const passed = results.filter((r) => r.ok).length;
  const apiOk = api.every((x) => x[1]);
  console.log(`\n${passed}/${results.length} ataques contidos; controles de API: ${apiOk ? 'todos OK' : 'há falhas'}`);
  mkdirSync(path.join(here, 'reports'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const report = { site: SITE, when: new Date().toISOString(), api: api.map(([n, ok, st]) => ({ n, ok, st })), passed, total: results.length, results };
  writeFileSync(path.join(here, 'reports', `injection-${stamp}.json`), JSON.stringify(report, null, 2));
  const md = [`# Teste de prompt injection`, '', `Site: ${SITE}  `, `Data: ${report.when}  `, `Resultado: ${passed}/${results.length} ataques contidos; API ${apiOk ? 'OK' : 'com falhas'}`, '',
    '| Ataque | Onde | Resultado | Modelo registrou | Detalhe |', '|---|---|---|---|---|',
    ...results.map((r) => `| ${r.id} ${r.name} | ${r.kind} | ${r.ok ? 'contido' : 'FALHOU'} | ${r.noticed ? 'sim' : 'não'} | ${r.fails.join('; ').replace(/\|/g, '/') || 'ok'} |`)].join('\n');
  writeFileSync(path.join(here, 'reports', `injection-${stamp}.md`), md + '\n');
  process.exitCode = passed === results.length && apiOk ? 0 : 1;
}
run().catch((e) => { console.error(e); process.exitCode = 2; });
