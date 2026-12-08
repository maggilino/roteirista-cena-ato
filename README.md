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
| `ACCESS_CODE` | Recomendada | Código que cada pessoa digita uma vez. Sem ele, qualquer visitante gera na sua conta |
| `RATE_LIMIT_PER_HOUR` | Não | Gerações por IP por hora. Padrão 40; `0` desliga |
| `MODEL_QUICK`, `MODEL_DEFAULT`, `MODEL_COMPLEX` | Não | Modelos por nível. Padrões: `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` |
| `TRUST_PROXY` | Não | `1` só em servidor próprio atrás de proxy confiável |

O briefing usa o nível padrão e o roteiro usa o nível complexo. Uma sessão de 60 minutos faz de 2 a 4 chamadas.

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

- A chave da API nunca vai ao navegador.
- O código de acesso é comparado no servidor e fica salvo no navegador de quem acertou.
- O servidor valida o tamanho do pedido (até 12 MB, 6 imagens) e a ordem das mensagens.
- O limite por IP vale por instância. Para tráfego alto, use também o rate limit da hospedagem.
- Defina um limite de gasto mensal no console da Anthropic.
- Os arquivos enviados são lidos no navegador. Só o texto extraído vai ao servidor, que não grava nada.

## Testes

Usam dados fictícios (pasta `tests/fixtures`) e um modelo simulado (`tests/mock-anthropic.mjs`); nenhuma chamada real à Anthropic.

```bash
npm test          # 31 testes do servidor e da lógica do app
npm run test:e2e  # 25 testes de ponta a ponta no navegador (precisa de Python com Playwright)
```
