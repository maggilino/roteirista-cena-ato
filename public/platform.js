// Ponte entre o app e o servidor: oferece claude.use('sample') e claude.use('downloads')
// fora do claude.ai, chamando /api/generate no próprio domínio.
(() => {
  const KEY = 'cenaato-access';
  const getCode = () => { try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; } };
  const setCode = (c) => { try { localStorage.setItem(KEY, c); } catch (e) {} };
  const err = (message, code) => Object.assign(new Error(message), { code });

  function askCode(message) {
    return new Promise((resolve) => {
      const d = document.createElement('dialog');
      d.setAttribute('aria-labelledby', 'acc-t');
      d.style.cssText = 'border:1px solid var(--line,#ccc);border-radius:12px;padding:22px;max-width:360px;width:calc(100% - 32px);background:var(--bg,#fff);color:var(--ink,#111)';
      d.innerHTML = '<form method="dialog" style="display:flex;flex-direction:column;gap:12px;margin:0">' +
        '<h2 id="acc-t" style="font-size:20px;margin:0">Código de acesso</h2>' +
        '<p style="margin:0;font-size:15px"></p>' +
        '<label style="font-weight:600;font-size:15px">Código<input name="c" type="password" autocomplete="current-password" required style="display:block;width:100%;margin-top:6px;padding:10px 12px;border:1px solid var(--line,#ccc);border-radius:8px;font-size:16px;min-height:44px;background:var(--panel,#f6f7f9);color:inherit"></label>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end"><button value="cancel" formnovalidate style="min-height:44px;padding:8px 14px;border-radius:8px;border:1px solid var(--line,#ccc);background:transparent;color:inherit;cursor:pointer">Cancelar</button>' +
        '<button value="ok" style="min-height:44px;padding:8px 16px;border-radius:8px;border:1px solid var(--ink,#111);background:var(--ink,#111);color:var(--bg,#fff);font-weight:600;cursor:pointer">Entrar</button></div></form>';
      d.querySelector('p').textContent = message;
      document.body.appendChild(d);
      d.addEventListener('close', () => {
        const v = d.returnValue === 'ok' ? d.querySelector('input').value.trim() : null;
        d.remove();
        resolve(v || null);
      });
      d.showModal();
      d.querySelector('input').focus();
    });
  }

  const toB64 = (blob) => new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] || '');
    r.onerror = () => no(r.error);
    r.readAsDataURL(blob);
  });

  async function call(body, opts, tries = 0) {
    let res;
    try {
      res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-access-code': getCode() },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw err('Sem conexão com o servidor. Verifique a internet e tente de novo.', 'network');
    }
    if (res.status === 401) {
      if (tries >= 3) throw err('Código de acesso inválido.', 'access');
      const c = await askCode(tries ? 'Código incorreto. Tente de novo.' : 'Este app é protegido. Digite o código de acesso que você recebeu.');
      if (c == null) throw err('Código de acesso necessário para gerar.', 'access');
      setCode(c);
      return call(body, opts, tries + 1);
    }
    if (res.status === 429) throw err('Muitas chamadas seguidas. Espere um pouco e tente de novo.', 'rate_limited');
    if (!res.ok || !res.body) {
      let m = '';
      try { m = (await res.json()).error; } catch (e) {}
      throw err(m || `O servidor respondeu com erro ${res.status}.`, 'server');
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', text = '', truncated = false, done = false;
    const handle = (line) => {
      if (!line) return;
      let m;
      try { m = JSON.parse(line); } catch (e) { return; }
      if (typeof m.t === 'string') { text += m.t; if (opts.onText) { try { opts.onText({ text, delta: m.t }); } catch (e) {} } }
      else if (m.done) { truncated = !!m.truncated; done = true; }
      else if (m.error) throw err(m.error, m.code || 'server');
    };
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    }
    handle((buf + dec.decode()).trim());
    if (!done && !text) throw err('A conexão caiu antes da resposta. Tente de novo.', 'network');
    return { text, truncated: truncated || !done };
  }

  async function sample(input, opts = {}) {
    const messages = Array.isArray(input) ? input.map((m) => ({ role: m.role, content: String(m.content) })) : [{ role: 'user', content: String(input) }];
    const images = [];
    for (const b of opts.images || []) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(b.type)) continue;
      images.push({ media_type: b.type, data: await toB64(b) });
    }
    return call({ messages, images, tier: opts.modelTier || 'default' }, opts);
  }
  sample.limits = async () => ({ images: true, maxPromptBytes: 900000 });
  sample.json = async (input, opts) => {
    const r = await sample(input, opts);
    const s = r.text.indexOf('{'), e = r.text.lastIndexOf('}');
    return JSON.parse(r.text.slice(s, e + 1));
  };

  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename || 'roteiro.md';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    },
  };

  window.claude = Object.freeze({ use: async (name) => (name === 'sample' ? sample : name === 'downloads' ? downloads : null) });
})();

// Aviso na tela inicial quando o servidor ainda não foi configurado para gerar.
(() => {
  const warn = () => fetch('/healthz', { cache: 'no-store' }).then((r) => r.json()).then((h) => {
    if (h && h.configured === false && !document.getElementById('cfgWarn')) {
      const box = document.querySelector('#vCreate .hero');
      if (!box) return;
      const d = document.createElement('div');
      d.id = 'cfgWarn'; d.className = 'alert info'; d.setAttribute('role', 'status');
      d.textContent = 'Este site ainda está sendo configurado: dá para ver os exemplos, mas gerar roteiros novos ainda não funciona.';
      box.appendChild(d);
    }
  }).catch(() => {});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', warn); else warn();
})();
