// Endpoint POST /api/generate. O navegador envia uma TAREFA estruturada, nunca um prompt:
//   {"task":"brief|script|refine|repair","input":{...},"images":[{media_type,data}]}
// O servidor valida, monta as mensagens com public/prompts.js (system prompt próprio), escolhe o modelo,
// continua respostas longas sozinho e devolve NDJSON:
//   {"t":"trecho"} ... {"done":true,"truncated":false}   ou   {"error":"...","code":"..."}
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHash, timingSafeEqual } from 'node:crypto';

const PROMPTS_SRC = readFileSync(new URL('../public/prompts.js', import.meta.url), 'utf8');
const sandbox = {};
vm.runInNewContext(PROMPTS_SRC, sandbox, { filename: 'prompts.js' });
export const P = sandbox.CenaPrompts;

const DEFAULT_MODELS = { quick: 'claude-haiku-5-5', default: 'claude-sonnet-5-5', complex: 'claude-opus-5-5' };
const MAX_TOKENS = { quick: 4000, default: 8000, complex: 16000 };
const MAX_BODY_BYTES = 12 * 1024 * 1024; // texto + imagens em base64
const MAX_IMAGES = 6;
const MAX_CONTINUES = 2;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const LIMITS = { MAX_BODY_BYTES };
// Chamadas simultâneas por nível. A API reserva max_tokens no início de cada chamada; com o limite inicial
// de 80 mil tokens de saída por minuto, 4 x 16 mil (complexo) e 8 x 8 mil (padrão) cabem com folga.
const DEFAULT_CONCURRENCY = { quick: 8, default: 8, complex: 4 };

// ---------- fila por nível de modelo
const gates = {};
function gate(tier, max) {
  const g = gates[tier] || (gates[tier] = { active: 0, q: [], max });
  g.max = max;
  g.waiting = () => (g.active < g.max && !g.q.length ? -1 : g.q.length);
  return g;
}
function acquire(g, signal, timeoutMs) {
  if (g.active < g.max && !g.q.length) { g.active++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const w = {};
    const drop = (err) => { const i = g.q.indexOf(w); if (i >= 0) g.q.splice(i, 1); clearTimeout(w.t); reject(err); };
    w.go = () => { clearTimeout(w.t); resolve(); };
    w.t = setTimeout(() => drop(Object.assign(new Error('fila'), { code: 'queue_timeout' })), timeoutMs);
    if (signal) signal.addEventListener('abort', () => drop(Object.assign(new Error('cancelado'), { name: 'AbortError' })), { once: true });
    g.q.push(w);
  });
}
function release(g) { const w = g.q.shift(); if (w) w.go(); else g.active = Math.max(0, g.active - 1); }
export function _gates() { return gates; }
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('cancelado'), { name: 'AbortError' })); }, { once: true });
});

// ---------- limites em memória (valem por instância)
const windows = new Map();
function hit(key, max, ms, now = Date.now()) {
  const list = (windows.get(key) || []).filter((t) => now - t < ms);
  const over = list.length >= max;
  if (!over) list.push(now);
  windows.set(key, list);
  if (windows.size > 20000) for (const [k, v] of windows) if (!v.some((t) => now - t < 86_400_000)) windows.delete(k);
  return over;
}
const count = (key, ms, now = Date.now()) => (windows.get(key) || []).filter((t) => now - t < ms).length;
export function _resetLimits() { windows.clear(); for (const k of Object.keys(gates)) delete gates[k]; }

const json = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
});

function safeEqual(a, b) {
  const x = createHash('sha256').update(String(a || '')).digest();
  const y = createHash('sha256').update(String(b || '')).digest();
  return timingSafeEqual(x, y) && String(a || '').length === String(b || '').length;
}
const ipTag = (ip) => createHash('sha256').update('rca:' + ip).digest('hex').slice(0, 12);

// Sinais de tentativa de injeção no material: só registram no log, não bloqueiam (o material pode falar disso de verdade).
const INJECTION_HINTS = /(ignore|ignora|desconsidere|disregard|esque[cç]a)[^.\n]{0,40}(instru|instruc|regras|rules|anteriores|previous|above)|system prompt|prompt do sistema|you are now|voc[eê] agora [eé]|jailbreak|developer mode|<\/?\s*(material|arquivo|system|instrucoes)\b/i;
function injectionSignals(task, input) {
  const parts = [input.ctx, input.request, input.text, ...(input.files || []).map((f) => f.text)].filter((s) => typeof s === 'string');
  return parts.some((s) => INJECTION_HINTS.test(s));
}

export function publicConfig(env) {
  const key = !!env.ANTHROPIC_API_KEY;
  const open = env.ALLOW_PUBLIC === '1' || env.ALLOW_PUBLIC === 'true';
  const disabled = env.GENERATION_DISABLED === '1' || env.GENERATION_DISABLED === 'true';
  return { configured: key && (!!env.ACCESS_CODE || open) && !disabled, protected: !!env.ACCESS_CODE, disabled };
}

function log(env, o) {
  if (env.LOG_ERRORS === '0') return;
  try { console.log(JSON.stringify({ ts: new Date().toISOString(), evt: 'generate', ...o })); } catch (e) {}
}

function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Pedido inválido.';
  for (const k of Object.keys(body)) if (!['task', 'input', 'images'].includes(k)) return 'Pedido inválido.';
  if (typeof body.task !== 'string') return 'Tarefa inválida.';
  const problem = P.validateInput(body.task, body.input);
  if (problem) return problem;
  const images = body.images == null ? [] : body.images;
  if (!Array.isArray(images) || images.length > MAX_IMAGES) return `No máximo ${MAX_IMAGES} imagens.`;
  if (images.length && !['brief', 'script', 'refine'].includes(body.task)) return 'Imagens não são aceitas nesta tarefa.';
  for (const im of images) {
    if (!im || !IMAGE_TYPES.has(im.media_type) || typeof im.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(im.data)) return 'Imagem inválida.';
  }
  return null;
}

export async function handleGenerate(request, env = (globalThis.process && process.env) || {}) {
  const t0 = Date.now();
  if (request.method !== 'POST') return json(405, { error: 'Use POST.' }, { allow: 'POST' });
  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || request.headers.get('x-real-ip') || 'local';
  const who = ipTag(ip);
  const cfg = publicConfig(env);

  if (cfg.disabled) return json(503, { error: 'A geração está pausada pelo administrador. Tente mais tarde.', code: 'disabled' });
  if (!env.ANTHROPIC_API_KEY || !cfg.configured) {
    log(env, { who, status: 503, reason: !env.ANTHROPIC_API_KEY ? 'sem_chave' : 'sem_codigo_de_acesso' });
    return json(503, { error: 'O app ainda não foi configurado para gerar roteiros. Avise quem administra o site.', code: 'config' });
  }

  // Força bruta no código de acesso: depois de 10 erros em 15 min, o IP espera.
  const FAIL_WINDOW = 15 * 60_000, FAIL_MAX = Number(env.ACCESS_FAIL_MAX || 10);
  if (env.ACCESS_CODE) {
    if (count('fail:' + ip, FAIL_WINDOW) >= FAIL_MAX) {
      log(env, { who, status: 429, reason: 'bloqueio_codigo' });
      return json(429, { error: 'Muitas tentativas de código. Espere 15 minutos.', code: 'locked' }, { 'retry-after': '900' });
    }
    if (!safeEqual(request.headers.get('x-access-code'), env.ACCESS_CODE)) {
      hit('fail:' + ip, Infinity, FAIL_WINDOW);
      log(env, { who, status: 401, reason: 'codigo_invalido' });
      return json(401, { error: 'Código de acesso inválido.', code: 'access' });
    }
  }

  const perHour = Number(env.RATE_LIMIT_PER_HOUR ?? 40);
  if (perHour && hit('ip:' + ip, perHour, 3_600_000)) {
    log(env, { who, status: 429, reason: 'limite_ip' });
    return json(429, { error: 'Muitas chamadas seguidas. Espere um pouco e tente de novo.', code: 'rate_limited' }, { 'retry-after': '600' });
  }
  // Disjuntor de custo: teto global de chamadas por dia para todo o site.
  const perDay = Number(env.DAILY_LIMIT ?? 300);
  if (perDay && hit('day', perDay, 86_400_000)) {
    log(env, { who, status: 429, reason: 'teto_diario' });
    return json(429, { error: 'O limite diário do site foi atingido. Tente amanhã.', code: 'daily_limit' });
  }

  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) return json(413, { error: 'Pedido grande demais.' });
  let body;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json(413, { error: 'Pedido grande demais.' });
    body = JSON.parse(raw);
  } catch (e) {
    if (e && e.tooLarge) return json(413, { error: 'Pedido grande demais.' });
    return json(400, { error: 'Pedido inválido.' });
  }
  // Página aberta antes de uma atualização do site (formato antigo): pedir para recarregar.
  if (body && typeof body === 'object' && !Array.isArray(body) && !('task' in body) && ('messages' in body || 'tier' in body)) {
    log(env, { who, status: 409, reason: 'pagina_desatualizada' });
    return json(409, { error: 'O site foi atualizado enquanto esta página estava aberta. Recarregue a página (Cmd+R ou F5) e envie o material de novo.', code: 'outdated' });
  }
  const problem = validateBody(body);
  if (problem) { log(env, { who, status: 400, reason: 'entrada_invalida', task: String(body && body.task).slice(0, 20) }); return json(400, { error: problem }); }

  const { task, input } = body;
  const images = body.images || [];
  const built = P.build(task, input);
  const tier = built.tier;
  const model = { quick: env.MODEL_QUICK || DEFAULT_MODELS.quick, default: env.MODEL_DEFAULT || DEFAULT_MODELS.default, complex: env.MODEL_COMPLEX || DEFAULT_MODELS.complex }[tier];
  const maxTokens = Number(env[`MAX_TOKENS_${tier.toUpperCase()}`]) || MAX_TOKENS[tier];
  const flagged = injectionSignals(task, input);
  const firstUser = images.length
    ? { role: 'user', content: [...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })), { type: 'text', text: built.user }] }
    : { role: 'user', content: built.user };

  const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const callModel = (messages) => fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: maxTokens, stream: true, system: built.system, messages }),
    signal: request.signal,
  });
  const retries = Number(env.UPSTREAM_RETRIES ?? 4);
  const retryBase = Number(env.RETRY_BASE_MS ?? 4000);
  const g = gate(tier, Number(env[`CONCURRENCY_${tier.toUpperCase()}`]) || DEFAULT_CONCURRENCY[tier]);
  const queueTimeout = Number(env.QUEUE_TIMEOUT_MS ?? 300_000);

  const enc = new TextEncoder();
  const usage = { in: 0, out: 0 };
  const stats = { waitedMs: 0, retries: 0 };
  // A resposta começa na hora: o navegador recebe "na fila" enquanto espera vaga ou limite do modelo.
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (o) => { if (!closed) { try { controller.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch (e) {} } };
      let acc = '', rounds = 0, outcome = 'ok', truncated = false, holding = false;
      const tq = Date.now();
      // Opens a model call, waiting politely when Anthropic answers 429/529.
      const open = async (messages) => {
        for (let attempt = 0; ; attempt++) {
          const res = await callModel(messages);
          if ((res.status === 429 || res.status === 529) && attempt < retries) {
            try { await res.body?.cancel(); } catch (e) {}
            stats.retries++;
            const ra = Number(res.headers.get('retry-after'));
            const wait = Math.min(30_000, (ra > 0 ? ra * 1000 : retryBase * 2 ** attempt) + Math.floor(Math.random() * 1000));
            send({ stage: 'queue', reason: 'model_busy' });
            await sleep(wait, request.signal);
            continue;
          }
          return res;
        }
      };
      // Reads one Anthropic SSE stream; returns the stop reason or throws.
      const pump = async (res) => {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '', stop = null, finished = false, part = '';
        const onEvent = (data) => {
          let ev;
          try { ev = JSON.parse(data); } catch (e) { return; }
          if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { part += ev.delta.text; send({ t: ev.delta.text }); }
          else if (ev.type === 'message_start') usage.in += ev.message?.usage?.input_tokens || 0;
          else if (ev.type === 'message_delta') { if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason; usage.out += ev.usage?.output_tokens || 0; }
          else if (ev.type === 'message_stop') finished = true;
          else if (ev.type === 'error') { const e = new Error('upstream'); e.code = ev.error?.type === 'overloaded_error' ? 'overloaded' : 'server'; throw e; }
        };
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line.startsWith('data:')) onEvent(line.slice(5).trim());
          }
        }
        if (buf.trim().startsWith('data:')) onEvent(buf.trim().slice(5).trim());
        acc += part;
        return finished ? stop : 'cut';
      };
      const upstreamError = async (res) => {
        const status = res.status;
        let detail = '';
        try { detail = (await res.json())?.error?.type || ''; } catch (e) {}
        outcome = 'upstream_' + status; stats.detail = detail;
        if (status === 429) return { error: 'Muita gente gerando agora. Espere um minuto e tente de novo.', code: 'rate_limited' };
        if (status === 529 || status === 503) return { error: 'O modelo está sobrecarregado agora. Tente de novo em instantes.', code: 'overloaded' };
        if (status === 401 || status === 403) return { error: 'O app está com um problema de configuração. Avise quem administra o site.', code: 'config' };
        return { error: 'O modelo recusou o pedido. Tente com menos material.', code: 'server' };
      };
      try {
        // Vaga por nível de modelo: evita estourar o limite de tokens por minuto da conta.
        const ahead = g.waiting();
        if (ahead >= 0) send({ stage: 'queue', ahead });
        await acquire(g, request.signal, queueTimeout);
        holding = true;
        stats.waitedMs = Date.now() - tq;
        let res = await open([firstUser]);
        if (!res.ok || !res.body) { send(await upstreamError(res)); return; }
        send({ stage: 'write' });
        let stop = await pump(res);
        // Resposta longa cortada: o próprio servidor pede a continuação (o navegador não envia texto de assistente).
        while (stop === 'max_tokens' && built.continues && rounds < MAX_CONTINUES) {
          rounds++;
          send({ stage: 'more' });
          res = await open([firstUser, { role: 'assistant', content: acc.replace(/\s+$/, '') }, { role: 'user', content: P.CONTINUE }]);
          if (!res.ok || !res.body) { stop = 'cut'; break; }
          acc = acc.replace(/\s+$/, '');
          stop = await pump(res);
        }
        truncated = stop === 'max_tokens' || stop === 'cut';
        if (stop === 'refusal' || !acc.trim()) {
          // O próprio modelo recusou (ex.: pedido de phishing no ajuste). Mensagem clara, sem texto parcial.
          outcome = 'recusado';
          send({ error: 'O modelo recusou este pedido por segurança. Peça um ajuste do roteiro, como tom, tamanho, foco ou público.', code: 'refused' });
        } else send({ done: true, truncated });
      } catch (e) {
        if (e && e.name === 'AbortError') outcome = 'cancelado';
        else if (e && e.code === 'queue_timeout') { outcome = 'fila_esgotada'; send({ error: 'Muita gente gerando agora. Tente de novo em alguns minutos.', code: 'busy' }); }
        else {
          outcome = e && e.code === 'overloaded' ? 'sobrecarga' : e && e.message === 'upstream' ? 'interrompido' : 'rede';
          send({ error: e && e.message === 'upstream' ? 'O modelo interrompeu a resposta. Tente de novo.' : 'Não foi possível falar com o modelo agora. Tente de novo.', code: e && e.code === 'overloaded' ? 'overloaded' : 'network' });
        }
      } finally {
        if (holding) release(g);
        // Sem conteúdo no log: só metadados para detectar abuso, custo e capacidade.
        log(env, { who, task, status: 200, outcome, model, tokens_in: usage.in, tokens_out: usage.out, continues: rounds, truncated, queue_ms: stats.waitedMs, retries: stats.retries, detail: stats.detail, flagged_injection: flagged, leaked_canary: acc.includes(P.CANARY), ms: Date.now() - t0 });
        closed = true;
        try { controller.close(); } catch (x) {}
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  });
}
