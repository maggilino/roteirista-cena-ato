// Endpoint POST /api/generate: recebe mensagens do app, chama a API da Anthropic
// e devolve o texto em streaming, uma linha JSON por pedaço:
//   {"t":"trecho"}  ...  {"done":true,"truncated":false}   ou   {"error":"...","code":"..."}
// Funciona com qualquer runtime que use Request/Response padrão (Vercel, Node 20+, Netlify, Deno).

const DEFAULT_MODELS = { quick: 'claude-haiku-5-5', default: 'claude-sonnet-5-5', complex: 'claude-opus-5-5' };
const MAX_TOKENS = { quick: 4000, default: 8000, complex: 24000 };
const MAX_BODY_BYTES = 12 * 1024 * 1024; // texto + imagens em base64
const MAX_TEXT_CHARS = 600_000;
const MAX_IMAGES = 6;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// Limite simples por IP, em memória (vale por instância do servidor).
const hits = new Map();
function rateLimited(ip, perHour) {
  if (!perHour) return false;
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 3_600_000);
  if (list.length >= perHour) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < 3_600_000)) hits.delete(k);
  return false;
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function validate(body) {
  if (!body || typeof body !== 'object') return 'Pedido inválido.';
  const { messages, images = [], tier = 'default' } = body;
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 9) return 'Mensagens inválidas.';
  let chars = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m.content !== 'string' || !m.content.trim()) return 'Mensagem vazia.';
    if (m.role !== (i % 2 === 0 ? 'user' : 'assistant')) return 'Ordem de mensagens inválida.';
    chars += m.content.length;
  }
  if (messages[messages.length - 1].role !== 'user') return 'A última mensagem precisa ser do usuário.';
  if (chars > MAX_TEXT_CHARS) return 'Material grande demais. Envie menos arquivos.';
  if (!Array.isArray(images) || images.length > MAX_IMAGES) return `No máximo ${MAX_IMAGES} imagens.`;
  for (const im of images) {
    if (!im || !IMAGE_TYPES.has(im.media_type) || typeof im.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(im.data)) return 'Imagem inválida.';
  }
  if (!Object.hasOwn(MAX_TOKENS, tier)) return 'Nível de modelo inválido.';
  return null;
}

export const LIMITS = { MAX_BODY_BYTES };

export async function handleGenerate(request, env = (globalThis.process && process.env) || {}) {
  if (request.method !== 'POST') return json(405, { error: 'Use POST.' });
  if (!env.ANTHROPIC_API_KEY) {
    if (env.LOG_ERRORS !== '0') console.error('config: ANTHROPIC_API_KEY ausente');
    return json(503, { error: 'O app ainda não foi configurado para gerar roteiros. Avise quem administra o site.', code: 'config' });
  }

  if (env.ACCESS_CODE && !safeEqual(request.headers.get('x-access-code'), env.ACCESS_CODE)) {
    return json(401, { error: 'Código de acesso inválido.', code: 'access' });
  }

  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || request.headers.get('x-real-ip') || 'local';
  if (rateLimited(ip, Number(env.RATE_LIMIT_PER_HOUR ?? 40))) {
    return json(429, { error: 'Muitas chamadas seguidas. Espere um pouco e tente de novo.', code: 'rate_limited' });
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
  const problem = validate(body);
  if (problem) return json(400, { error: problem });

  const tier = body.tier || 'default';
  const models = {
    quick: env.MODEL_QUICK || DEFAULT_MODELS.quick,
    default: env.MODEL_DEFAULT || DEFAULT_MODELS.default,
    complex: env.MODEL_COMPLEX || DEFAULT_MODELS.complex,
  };
  const messages = body.messages.map((m, i) => {
    const text = m.role === 'assistant' ? m.content.replace(/\s+$/, '') : m.content;
    if (i === 0 && body.images && body.images.length) {
      return {
        role: 'user',
        content: [
          ...body.images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })),
          { type: 'text', text },
        ],
      };
    }
    return { role: m.role, content: text };
  });

  const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  let upstream;
  try {
    upstream = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: models[tier], max_tokens: Number(env[`MAX_TOKENS_${tier.toUpperCase()}`]) || MAX_TOKENS[tier], stream: true, messages }),
      signal: request.signal,
    });
  } catch (e) {
    return json(502, { error: 'Não foi possível falar com o modelo agora. Tente de novo.' });
  }
  if (!upstream.ok || !upstream.body) {
    const status = upstream.status;
    let detail = '';
    try { detail = (await upstream.json())?.error?.message || ''; } catch (e) {}
    if (env.LOG_ERRORS !== '0') console.error('anthropic', status, detail);
    if (status === 429) return json(429, { error: 'O modelo está recebendo muitas chamadas. Espere um minuto e tente de novo.', code: 'rate_limited' });
    if (status === 529 || status === 503) return json(503, { error: 'O modelo está sobrecarregado agora. Tente de novo em instantes.' });
    if (status === 401 || status === 403) return json(503, { error: 'O app está com um problema de configuração. Avise quem administra o site.', code: 'config' });
    return json(502, { error: 'O modelo recusou o pedido. Tente com menos material.' });
  }

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (o) => controller.enqueue(enc.encode(JSON.stringify(o) + '\n'));
      const reader = upstream.body.getReader();
      const dec = new TextDecoder();
      let buf = '', stop = null, finished = false;
      const onEvent = (data) => {
        let ev;
        try { ev = JSON.parse(data); } catch (e) { return; }
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') send({ t: ev.delta.text });
        else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
        else if (ev.type === 'message_stop') { send({ done: true, truncated: stop === 'max_tokens' }); finished = true; }
        else if (ev.type === 'error') { send({ error: 'O modelo interrompeu a resposta. Tente de novo.', code: ev.error?.type === 'overloaded_error' ? 'overloaded' : 'server' }); finished = true; }
      };
      try {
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
        if (!finished) send({ done: true, truncated: true });
      } catch (e) {
        if (!(e && e.name === 'AbortError')) { try { send({ error: 'A conexão com o modelo caiu. Tente de novo.', code: 'network' }); } catch (x) {} }
      } finally {
        try { controller.close(); } catch (x) {}
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  });
}
