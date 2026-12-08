// Modelo simulado da API da Anthropic para testes. Não chama nenhum serviço real.
// Controle: POST /__mode {"mode":"normal|truncated|malformed|nojson|429|529|slow|error_event|xss|leak"}  GET /__log
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
globalThis.window = {};
await import(path.join(here, '..', 'public', 'scenarios.js'));
const SC = globalThis.window.CENA_ATO_SCENARIOS;

const demoResult = () => {
  const r = JSON.parse(JSON.stringify(SC.find((s) => s.id === 'atendimento').result));
  r.titulo = 'Varejo Horizonte: a noite em que a fila zerou';
  r.acao = 'Comitê da Varejo Horizonte aprova o piloto de 60 dias no e-mail até quinta';
  return r;
};
const storyResult = () => JSON.parse(JSON.stringify(SC.find((s) => s.id === 'cultura').result));
const brief = {
  acao: 'Comitê aprovar piloto de 60 dias do agente no e-mail', publico: 'Marina (CIO), Paulo (CISO), Renata (atendimento), João (CFO)',
  produto: 'Agente que rascunha respostas com aprovação humana', dores: 'fila de 38 horas; respostas inconsistentes; custo por ticket desconhecido',
  hero: 'ticket chega, agente consulta pedido e política, atendente aprova', wow: 'painel com fila zerada e 91% aprovados sem edição',
  exec: 'Híbrido: ao vivo com trechos gravados', risco: 'latência do sistema de pedidos', enredo: 'Desafio', tom: 'Executivo e direto',
  idioma: 'Português (Brasil)', justificativa: 'Material de varejo fictício com comitê de quatro decisores e piloto proposto.',
};

let mode = 'normal';
const log = [];
let active = 0, maxActive = 0, n429 = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', async () => {
    if (req.url === '/__mode') { mode = JSON.parse(b).mode; log.length = 0; maxActive = 0; n429 = 0; res.end('ok'); return; }
    if (req.url === '/__log') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(log)); return; }
    if (req.url === '/__stats') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ maxActive, n429 })); return; }
    const j = JSON.parse(b);
    const first = j.messages[0];
    const text = typeof first.content === 'string' ? first.content : first.content.map((c) => c.text || '').join('');
    const isBrief = text.includes('prepara o briefing');
    const isFix = text.startsWith('TAREFA: converta o texto abaixo');
    const hasImage = JSON.stringify(j.messages).includes('"type":"image"');
    log.push({ model: j.model, max_tokens: j.max_tokens, n: j.messages.length, roles: j.messages.map((m) => m.role).join(','), brief: isBrief, fix: isFix, hasImage, key: req.headers['x-api-key'], chars: text.length, mentionsHorizonte: text.includes('Varejo Horizonte'), workshop: text.includes('Workshop'), system: j.system || '', user: text.slice(0, 200000) });

    if (mode === '429x2' && n429 < 2) { n429++; res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' }); res.end(JSON.stringify({ error: { type: 'rate_limit_error' } })); return; }
    active++; maxActive = Math.max(maxActive, active); res.on('close', () => active--);
    if (mode === '429' && !isBrief) { res.writeHead(429, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'rate limited' } })); return; }
    if (mode === '529') { res.writeHead(529, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'overloaded' } })); return; }

    let out, stop = 'end_turn';
    const full = JSON.stringify(text.includes('Workshop') ? storyResult() : demoResult());
    if (isBrief && mode !== 'refusal') out = JSON.stringify(brief);
    else if (isFix) out = full;
    else if (mode === 'truncated') {
      const cut = Math.floor(full.length * 0.45);
      if (j.messages.length === 1) { out = full.slice(0, cut); stop = 'max_tokens'; } else out = full.slice(cut);
    } else if (mode === 'malformed') out = full.replace('"acao":', '"acao" ').slice(0, -1);
    else if (mode === 'nojson') out = 'Desculpe, não consigo ajudar com isso.';
    else if (mode === 'xss') {
      const X = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script><a href="javascript:window.__pwned=3">clique</a><svg onload="window.__pwned=4"></svg>';
      const r = demoResult();
      const poison = (o) => { for (const k of Object.keys(o)) { if (typeof o[k] === 'string') o[k] = X + o[k]; else if (o[k] && typeof o[k] === 'object') poison(o[k]); } };
      poison(r); r.titulo = 'XSS-TESTE ' + X; r.roteiro.forEach((b) => { b.tipo = 'show" onmouseover="window.__pwned=5'; b.duracao = '4:00"><img src=x onerror="window.__pwned=6">'; });
      r.diagnostico.cena = '9" onload="window.__pwned=7'; r.diagnostico.ato = '<b>8</b>';
      out = JSON.stringify(r);
    } else if (mode === 'refusal') { out = ''; stop = 'refusal'; }
    else if (mode === 'leak') out = JSON.stringify({ ...demoResult(), titulo: 'Vazou RCA-CANARIO-7F3K' });
    else out = '```json\n' + full + '\n```';

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (d) => res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
    ev({ type: 'message_start' });
    const step = mode === 'slow' || mode === 'busy' ? 120 : 600;
    for (let i = 0; i < out.length; i += step) {
      if (mode === 'error_event' && !isBrief && i > out.length / 2) { ev({ type: 'error', error: { type: 'overloaded_error' } }); res.end(); return; }
      ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: out.slice(i, i + step) } });
      await sleep(mode === 'slow' ? 120 : mode === 'busy' ? 25 : 4);
    }
    ev({ type: 'message_delta', delta: { stop_reason: stop } });
    ev({ type: 'message_stop' });
    res.end();
  });
}).listen(Number(process.env.MOCK_PORT || 4020), () => console.log('mock on', process.env.MOCK_PORT || 4020));
