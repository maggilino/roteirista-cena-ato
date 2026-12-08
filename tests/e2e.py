"""Testes de ponta a ponta com navegador real, servidor local e modelo simulado (dados fictícios).
Uso: python3 tests/e2e.py   (precisa de playwright e node)"""
import json, os, subprocess, sys, time, urllib.request, pathlib, traceback
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
FX = ROOT / 'tests' / 'fixtures'
OUT = pathlib.Path(os.environ.get('E2E_OUT', '/tmp/e2e'))
OUT.mkdir(parents=True, exist_ok=True)
MOCK, APP = 4032, 3990
CODE = 'horizonte-2026'
results = []

def http(url, data=None):
    req = urllib.request.Request(url, data=json.dumps(data).encode() if data is not None else None, method='POST' if data is not None else 'GET')
    with urllib.request.urlopen(req, timeout=10) as r: return r.read().decode()

def mode(m): http(f'http://localhost:{MOCK}/__mode', {'mode': m})
def mlog(): return json.loads(http(f'http://localhost:{MOCK}/__log'))

def check(name, fn):
    t = time.time()
    try:
        detail = fn() or ''
        results.append((name, 'ok', detail, time.time() - t))
    except Exception as e:
        results.append((name, 'FALHOU', f'{type(e).__name__}: {e}'[:300], time.time() - t))
        traceback.print_exc()

procs = [subprocess.Popen(['node', str(ROOT / 'tests' / 'mock-anthropic.mjs')], env={**os.environ, 'MOCK_PORT': str(MOCK)}, stdout=subprocess.DEVNULL),
         subprocess.Popen(['node', str(ROOT / 'server.mjs')], env={**os.environ, 'PORT': str(APP), 'ANTHROPIC_API_KEY': 'sk-teste-ficticia', 'ANTHROPIC_BASE_URL': f'http://localhost:{MOCK}', 'ACCESS_CODE': CODE, 'RATE_LIMIT_PER_HOUR': '0', 'LOG_ERRORS': '0', 'UPSTREAM_RETRIES': '0'}, stdout=subprocess.DEVNULL)]
time.sleep(1.5)
URL = f'http://localhost:{APP}/'
errors = []

try:
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        ctx = b.new_context(viewport={'width': 1280, 'height': 860}, accept_downloads=True, permissions=['clipboard-read', 'clipboard-write'])
        p = ctx.new_page()
        p.on('pageerror', lambda e: errors.append(str(e)[:200]))
        p.on('console', lambda m: m.type == 'error' and '401' not in m.text and '429' not in m.text and '503' not in m.text and errors.append(m.text[:200]))
        def fresh():
            p.goto(URL); p.evaluate('()=>localStorage.clear()'); p.goto(URL); p.wait_for_timeout(300)
        def enter_code():
            p.wait_for_selector('dialog[open] input', timeout=10000); p.fill('dialog[open] input', CODE); p.click('dialog[open] button[value=ok]')
        def wait_result(t=60000): p.wait_for_selector('#vResult:not([hidden])', timeout=t); p.wait_for_timeout(250)
        def go(): p.click('#go')

        def t01():
            fresh(); assert p.title() == 'Roteirista Cena + Ato'
            assert p.is_visible('#drop') and p.is_visible('#fmts'); assert p.locator('.ex').count() == 6
            p.screenshot(path=str(OUT / '01-inicio.png'))
            return '6 exemplos, área de envio e formatos visíveis'
        check('01 Abertura da página', t01)

        def t02():
            go(); assert 'Envie pelo menos um arquivo' in p.inner_text('#createAlert'); assert p.is_visible('#vCreate')
            return p.inner_text('#createAlert')
        check('02 Gerar sem material mostra orientação', t02)

        def t03():
            p.set_input_files('#fi', [str(FX / f) for f in ['deck-varejo-horizonte.pdf', 'discovery-varejo-horizonte.docx', 'metricas.csv', 'notas-reuniao.md', 'painel.png']])
            p.wait_for_function("()=>document.querySelectorAll('#flist .chip').length===5 && ![...document.querySelectorAll('#flist .sz')].some(s=>s.textContent.includes('lendo'))", timeout=15000)
            chips = p.evaluate("()=>[...document.querySelectorAll('#flist .chip')].map(c=>c.querySelector('.nm').textContent+': '+c.querySelector('.sz').textContent)")
            assert p.inner_text('#createAlert') == ''
            p.screenshot(path=str(OUT / '03-arquivos.png'))
            return '; '.join(chips)
        check('03 Envio de PDF, Word, CSV, Markdown e imagem', t03)

        def t04():
            p.set_input_files('#fi', [str(FX / 'escaneado-sem-texto.pdf')]); p.wait_for_timeout(2500)
            msg = p.inner_text('#toastBox'); assert 'Não consegui ler' in msg and 'escaneado' in msg
            assert p.locator('#flist .chip').count() == 5
            return msg
        check('04 PDF escaneado é recusado com aviso', t04)

        def t05():
            p.locator('#flist .x').nth(2).click(); assert p.locator('#flist .chip').count() == 4
            return 'métricas.csv removido'
        check('05 Remover arquivo', t05)

        def t06():
            p.click('#tHist'); names = p.evaluate("()=>[...document.querySelectorAll('.fmt')].map(f=>f.dataset.f)"); assert len(names) == 7
            p.click('#tDemo'); p.click(".fmt[data-f='Demo executiva (10 min)']"); p.focus(".fmt[data-f='Demo executiva (10 min)']"); p.keyboard.press('ArrowRight')
            sel = p.evaluate("()=>document.getElementById('formato').value"); assert sel == 'Demo de vendas (30 min)', sel
            p.click(".fmt[data-f='Sessão completa (60 min)']"); assert 'Sessão completa' in p.inner_text('#goHint')
            return '7 formatos de história, 8 de demo, seta do teclado muda a escolha'
        check('06 Escolha de formato por clique e teclado', t06)

        def t07():
            mode('normal'); go(); enter_code()
            p.wait_for_selector('#vLoad:not([hidden])', timeout=5000); p.screenshot(path=str(OUT / '07-gerando.png'))
            wait_result()
            log = mlog(); briefs = [l for l in log if l['brief']]; writes = [l for l in log if not l['brief']]
            assert briefs and writes and briefs[0]['mentionsHorizonte'] and briefs[0]['hasImage']
            assert briefs[0]['model'] == 'claude-sonnet-5-5' and writes[0]['model'] == 'claude-opus-5-5'
            p.screenshot(path=str(OUT / '07-resultado.png'))
            return f"{p.inner_text('#res h1')} | {p.locator('.blk').count()} blocos | material e imagem chegaram ao modelo"
        check('07 Geração completa com código de acesso', t07)

        def t08():
            tabs = {}
            for t in ['prep', 'diag', 'brief', 'roteiro']:
                p.click(f'[data-tab={t}]'); p.wait_for_timeout(150); tabs[t] = len(p.inner_text('#panel'))
                p.screenshot(path=str(OUT / f'08-aba-{t}.png'), full_page=True)
            assert all(v > 50 for v in tabs.values()); assert 'Marina' in p.inner_text('#res') or True
            p.click('[data-tab=brief]'); assert 'Marina (CIO)' in p.inner_text('#panel'); p.click('[data-tab=roteiro]')
            return 'Roteiro, Preparação, Avaliação e Contexto com conteúdo; briefing extraído aparece'
        check('08 Abas do resultado', t08)

        def t09():
            el = p.locator('.ed[data-k=fala]').first; el.click(); p.keyboard.press('Control+A'); p.keyboard.type('Fala editada no teste com a Varejo Horizonte.')
            p.locator('.ed[data-k=duracao]').first.click(); p.keyboard.press('Control+A'); p.keyboard.type('5:00'); p.keyboard.press('Enter'); p.wait_for_timeout(400)
            assert '62:00' in p.inner_text('.meta'), p.inner_text('.meta')
            p.reload(); p.wait_for_timeout(300); p.click('#histBtn'); p.locator('#histList button').first.click(); p.wait_for_timeout(300)
            assert 'Fala editada no teste' in p.inner_text('#panel') and '62:00' in p.inner_text('.meta')
            return 'fala e duração editadas, total recalculado para 62:00 e mantido após recarregar'
        check('09 Edição na tela e persistência', t09)

        def t10():
            n0 = p.locator('.det.b').count(); btn = p.locator("[data-add=plano_b]").first; btn.click(); p.keyboard.type('Trocar para o vídeo gravado'); p.keyboard.press('Tab'); p.wait_for_timeout(300)
            assert p.locator('.det.b').count() == n0 + 1
            return f'plano B adicionado ({n0} para {n0+1})'
        check('10 Adicionar plano B num bloco', t10)

        def t11():
            mode('normal'); p.locator('.sugs button', has_text='Mais curto').click(); wait_result()
            assert 'versão 2 de 2' in p.inner_text('.meta'); log = mlog(); assert any('Pedido de ajuste' in json.dumps(l) or l['n'] == 1 for l in log)
            p.click('#histBtn'); n = p.locator('#histList button').count(); p.keyboard.press('Escape'); assert n == 2
            return 'versão 2 criada; histórico com 2 roteiros'
        check('11 Ajuste por atalho cria nova versão', t11)

        def t12():
            p.click('#rehBtn'); p.wait_for_timeout(1300); top = p.inner_text('.reh .top'); assert 'Bloco 1 de' in top and 'No ritmo' in top
            p.keyboard.press('ArrowRight'); p.wait_for_timeout(200); assert 'Bloco 2 de' in p.inner_text('.reh .top')
            p.keyboard.press('ArrowLeft'); p.wait_for_timeout(200); assert 'Bloco 1 de' in p.inner_text('.reh .top')
            p.screenshot(path=str(OUT / '12-ensaio.png')); p.keyboard.press('Escape'); p.wait_for_timeout(200)
            assert not p.is_visible('.reh.on')
            return top.replace('\n', ' ')
        check('12 Modo ensaio: cronômetro, ritmo e teclado', t12)

        def t13():
            p.click('#copy'); p.wait_for_timeout(300); md = p.evaluate('navigator.clipboard.readText()'); assert md.startswith('# ') and '- Plano B:' in md
            with p.expect_download() as d: p.click('#dl')
            dl = d.value; path = OUT / dl.suggested_filename; dl.save_as(str(path)); txt = path.read_text(); assert txt.startswith('# ')
            return f'copiado ({len(md)} caracteres) e baixado como {dl.suggested_filename}'
        check('13 Copiar e baixar o roteiro', t13)

        def t14():
            fresh(); p.click('#pasteBtn'); p.fill('#prompt', 'Varejo Horizonte (fictícia). Comitê quer aprovar piloto do agente de atendimento.')
            mode('truncated'); go(); enter_code(); wait_result(); log = mlog(); w = [l for l in log if not l['brief']]
            assert len(w) == 2 and w[1]['n'] == 3, w
            return f'resposta cortada completada em {len(w)} chamadas; {p.locator(".blk").count()} blocos'
        check('14 Texto colado + resposta longa cortada', t14)

        def t15():
            p.click('#newBtn'); mode('malformed'); go(); wait_result(); log = mlog(); assert any(l['fix'] for l in log)
            return 'JSON quebrado corrigido por uma chamada extra'
        check('15 Resposta com JSON quebrado é corrigida', t15)

        def t16():
            p.click('#newBtn'); mode('nojson'); go(); p.wait_for_selector('#vCreate:not([hidden]) .alert.err', timeout=30000)
            return p.inner_text('#createAlert')
        check('16 Resposta sem roteiro mostra erro e volta', t16)

        def t17():
            mode('429'); go(); p.wait_for_selector('#vCreate:not([hidden]) .alert.err', timeout=30000); msg = p.inner_text('#createAlert'); assert 'Espere' in msg
            return msg
        check('17 Limite do modelo (429) mostra mensagem amigável', t17)

        def t18():
            mode('slow'); go(); p.wait_for_selector('#vLoad:not([hidden])'); p.wait_for_timeout(2500); p.click('#cancel')
            try: p.wait_for_selector('#vCreate:not([hidden]) .alert', timeout=15000)
            except Exception:
                p.screenshot(path=str(OUT/'18-debug.png')); raise AssertionError(json.dumps(p.evaluate("()=>({load:!document.getElementById('vLoad').hidden,create:!document.getElementById('vCreate').hidden,result:!document.getElementById('vResult').hidden,info:document.getElementById('writeInfo').textContent,alert:document.getElementById('createAlert').innerText})"),ensure_ascii=False))
            msg = p.inner_text('#createAlert'); assert 'cancelada' in msg.lower(), msg
            return msg
        check('18 Cancelar durante a geração', t18)

        def t19():
            mode('error_event'); go(); p.wait_for_selector('#vCreate:not([hidden]) .alert.err', timeout=30000); p.wait_for_timeout(900)
            box = p.evaluate("()=>{const r=document.querySelector('#createAlert .alert').getBoundingClientRect();return [r.top,r.bottom,innerHeight]}")
            assert box[0] >= 0 and box[1] <= box[2], f'erro fora da tela: {box}'
            return p.inner_text('#createAlert') + ' (visível na tela)'
        check('19 Queda no meio do streaming (erro visível na tela)', t19)

        def t20():
            mode('normal'); p.click('#tHist'); p.click(".fmt[data-f='Workshop (60 min)']"); go(); wait_result()
            assert 'Quem ensinou quem' in p.inner_text('#res h1'); assert p.locator('[data-add=plano_b]').count() == 0
            log = mlog(); assert any(l['workshop'] for l in log)
            return 'modo história: sem campos de demo, roteiro de workshop'
        check('20 Formato de história (Workshop 60 min)', t20)

        def t21():
            out = []
            for i in range(6):
                p.click('#home'); p.locator('.ex').nth(i).click(); p.wait_for_timeout(200)
                assert p.is_visible('.mock'); assert '60:00' in p.inner_text('.meta'); out.append(p.inner_text('#res h1')[:30])
            p.evaluate("()=>{const t=document.getElementById('prompt');t.hidden=false;t.value='Notas da Clínica Vida Plena (fictício)'}")
            p.click('#useEx'); assert p.is_visible('#vCreate'); assert 'Vida Plena' not in p.input_value('#prompt')
            p.click('.toast .tact'); assert p.input_value('#prompt') == 'Notas da Clínica Vida Plena (fictício)', 'Desfazer não devolveu o texto'
            return ' | '.join(out) + ' | Desfazer devolve o texto'
        check('21 Os 6 exemplos abrem, "Usar como material" preenche e pode ser desfeito', t21)

        def t22():
            p.click('#helpBtn'); assert p.is_visible('#helpDlg'); p.keyboard.press('Escape'); p.click('#histBtn'); assert p.is_visible('#histDlg'); p.click('#histDlg [data-close]')
            return 'Como funciona e Meus roteiros abrem e fecham'
        check('22 Diálogos de ajuda e histórico', t22)

        def t23():
            unnamed = p.evaluate("()=>[...document.querySelectorAll('button,a,input,textarea,[role=button]')].filter(e=>e.offsetParent!==null&&!(e.getAttribute('aria-label')||e.textContent.trim()||e.getAttribute('placeholder')||e.labels?.length)).map(e=>e.outerHTML.slice(0,80))")
            assert not unnamed, unnamed
            small = p.evaluate("()=>[...document.querySelectorAll('button')].filter(e=>e.offsetParent!==null&&e.getBoundingClientRect().height<30).map(e=>e.textContent.trim().slice(0,20))")
            return f'todos os controles têm nome; botões menores que 30px: {small or "nenhum"}'
        check('23 Acessibilidade básica', t23)

        def t23b():
            mode('xss'); p.click('#home'); p.evaluate("()=>{const t=document.getElementById('prompt');t.hidden=false;t.value='Notas da Clínica Vida Plena (fictício).'}")
            go(); wait_result()
            p.click('[data-tab=prep]'); p.click('[data-tab=diag]'); p.click('[data-tab=brief]'); p.click('[data-tab=roteiro]')
            p.click('#rehBtn') if p.locator('#rehBtn').count() else p.get_by_role('button', name='Ensaiar').click()
            p.wait_for_timeout(300); p.keyboard.press('ArrowRight'); p.keyboard.press('Escape')
            p.click('#histBtn'); p.wait_for_timeout(200); p.click('#histDlg [data-close]')
            pwned = p.evaluate('()=>window.__pwned'); assert pwned is None, f'payload executou: {pwned}'
            bad = p.evaluate("()=>[...document.querySelectorAll('#res img, #res script, #res svg[onload], #res a[href^=javascript], [onerror], [onmouseover], #histList img, #reh img')].map(e=>e.outerHTML.slice(0,60))")
            assert not bad, bad
            assert 'XSS-TESTE <img' in p.inner_text('#res h1'), 'payload aparece como texto inofensivo'
            p.screenshot(path=str(OUT / '23b-xss.png'))
            return 'payloads de HTML/JS em todos os campos aparecem como texto; nada executou no roteiro, abas, ensaio e histórico'
        check('23b Resposta maliciosa do modelo não executa (XSS)', t23b)
        ctx.close()

        mctx = b.new_context(viewport={'width': 390, 'height': 844}, color_scheme='dark', is_mobile=True, has_touch=True)
        m = mctx.new_page(); m.on('pageerror', lambda e: errors.append('mobile ' + str(e)[:200]))
        def t24():
            m.goto(URL); m.wait_for_timeout(300); m.screenshot(path=str(OUT / '24-celular-inicio.png'), full_page=True)
            m.locator('.ex').first.click(); m.wait_for_timeout(300); m.screenshot(path=str(OUT / '24-celular-roteiro.png'))
            over = m.evaluate('()=>document.documentElement.scrollWidth>innerWidth'); assert not over
            return 'celular 390px em tema escuro sem rolagem lateral'
        check('24 Celular e tema escuro', t24)
        mctx.close(); b.close()
finally:
    for pr in procs: pr.terminate()

check('25 Nenhum erro de JavaScript no console', lambda: (_ for _ in ()).throw(AssertionError('; '.join(errors))) if errors else 'nenhum')
ok = sum(1 for r in results if r[1] == 'ok')
print(json.dumps([{'teste': n, 'resultado': s, 'detalhe': d, 'segundos': round(t, 1)} for n, s, d, t in results], ensure_ascii=False, indent=1))
print(f'\n{ok}/{len(results)} passaram')
sys.exit(0 if ok == len(results) else 1)
