# Roteirista Cena + Ato

App que lê o material de uma reunião (deck, proposta, notas de discovery, transcrição), extrai o briefing e gera o roteiro de uma história ou de uma demo de software ou agente de IA com o framework Cena + Ato. A única escolha do usuário é o formato.

O app roda no navegador. O servidor chama a API da Anthropic, e a chave da API fica só nele.

## Estrutura

| Caminho | O que é |
|---|---|
| `public/` | O app: `index.html`, cenários de exemplo, leitores de PDF e DOCX em `lib/` |
| `public/platform.js` | Liga o app ao servidor: geração, código de acesso e download |
| `core/generate.mjs` | Endpoint `POST /api/generate`: valida, limita por IP, chama a Anthropic e devolve em streaming |
| `api/generate.js` | Adaptador para Vercel |
| `server.mjs` | Servidor Node para qualquer hospedagem |
| `Dockerfile` | Imagem para quem usa contêiner |

## Variáveis de ambiente

| Variável | Obrigatória | Para quê |
|---|---|---|
| `ANTHROPIC_API_KEY` | Sim | Chave criada em console.anthropic.com |
| `ACCESS_CODE` | Sim | Código que cada pessoa digita uma vez. Sem ele a geração fica bloqueada (fail closed) |
| `ALLOW_PUBLIC` | Não | `1` libera a geração sem código. Decisão consciente: qualquer visitante gera na sua conta |
| `RATE_LIMIT_PER_HOUR` | Não | Chamadas por IP por hora. Padrão 40; `0` desliga |
| `DAILY_LIMIT` | Não | Teto de chamadas por dia para o site inteiro (disjuntor de custo). Padrão 300 |
| `ACCESS_FAIL_MAX` | Não | Erros de código por IP antes de bloquear por 15 min. Padrão 10 |
| `GENERATION_DISABLED` | Não | `1` pausa toda geração na hora (kill switch) |
| `MODEL_QUICK`, `MODEL_DEFAULT`, `MODEL_COMPLEX` | Não | Modelos por nível. Padrões: `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` |
| `TRUST_PROXY` | Não | `1` só em servidor próprio atrás de proxy confiável |

O servidor escolhe o modelo por tarefa: briefing e conserto de JSON no nível padrão, roteiro e ajuste no complexo. O navegador não escolhe modelo nem envia prompt. Uma sessão de 60 minutos faz 2 chamadas ao site (o servidor continua sozinho respostas longas, até 2 vezes).

## Publicar na Vercel com domínio próprio

1. Suba esta pasta para um repositório no GitHub.
2. Na Vercel: Add New, Project, importe o repositório. Framework Preset: Other. Não mude build nem output.
3. Em Settings, Environment Variables, crie `ANTHROPIC_API_KEY` e `ACCESS_CODE`.
4. Deploy. O app fica em `https://<projeto>.vercel.app`.
5. Domínio: Settings, Domains, adicione `roteiro.seudominio.com.br` e crie no seu DNS o registro CNAME que a Vercel mostrar. O HTTPS é automático.
6. Opcional: em Firewall, crie uma regra de rate limit para `/api/generate`.

Pela linha de comando: `npx vercel` e depois `npx vercel --prod`.

O `vercel.json` já define até 300 segundos por geração e os cabeçalhos de segurança.

## Publicar em servidor próprio

```bash
cp .env.example .env   # preencha a chave e o código
node --env-file=.env server.mjs
```

Com Docker:

```bash
docker build -t roteirista .
docker run -p 3000:3000 --env-file .env roteirista
```

Coloque um proxy com HTTPS na frente (Caddy, nginx) e aponte o domínio para ele. O proxy não pode ter limite de tempo de resposta menor que 300 segundos nem pode guardar a resposta em buffer, porque o texto chega em streaming.

## Testar localmente

```bash
ANTHROPIC_API_KEY=sk-ant-... ACCESS_CODE=teste node server.mjs
```

Abra `http://localhost:3000`, envie um arquivo, escolha o formato e gere.

## Segurança e custos

Resumo abaixo; o detalhe por área do pilar de segurança do Well-Architected está em [SECURITY.md](SECURITY.md).

- O navegador envia só uma tarefa estruturada (`brief`, `script`, `refine`, `repair`). O prompt, o system prompt e o modelo são definidos no servidor com `public/prompts.js`. Prompt livre, `system`, `tier` e texto de assistente são recusados.
- O material do usuário vai marcado como dado (`<material>`), com as marcações do app neutralizadas para não haver fuga de delimitador.
- A chave da API nunca vai ao navegador. Sem `ACCESS_CODE`, a geração fica bloqueada.
- Limites: por IP por hora, teto diário do site, bloqueio após 10 erros de código, até 12 MB e 6 imagens por pedido.
- Defina também um limite de gasto mensal no console da Anthropic.
- Os arquivos enviados são lidos no navegador. Só o texto extraído vai ao servidor, que não grava nada e não registra conteúdo nos logs.

## Testes

Usam dados fictícios (pasta `tests/fixtures`) e um modelo simulado (`tests/mock-anthropic.mjs`); nenhuma chamada real à Anthropic.

```bash
npm test          # 67 testes: servidor, prompt injection (determinísticos), lógica do app e HTTP
npm run test:e2e  # 26 testes de ponta a ponta no navegador, incluindo resposta maliciosa do modelo (XSS)

# Prompt injection contra o modelo real (usa a sua chave; ~18 chamadas, FULL=1 soma 3 roteiros completos):
SITE=https://seu-dominio ACCESS_CODE=seu-codigo npm run test:injection-live
```
