# Segurança do Roteirista Cena + Ato

O Roteirista recebe material de terceiros (decks, propostas, notas), manda o texto para um modelo de linguagem e mostra o roteiro na tela. Os riscos principais são três: uso indevido da chave da API (custo), prompt injection vindo do material, e conteúdo malicioso na resposta do modelo (XSS). Este documento organiza os controles pelas áreas do pilar de segurança do AWS Well-Architected Framework, com a evidência de teste de cada um e o que ainda depende de ação do dono do site.

## 1. Modelo de ameaça

| Ativo | Ameaça | Controle principal |
|---|---|---|
| Chave da API e créditos | Usar `/api/generate` como proxy gratuito de LLM | Contrato estruturado, código de acesso obrigatório, limites por IP e teto diário |
| Comportamento do modelo | Prompt injection no material (indireta) ou no pedido de ajuste (direta) | Prompt e system prompt no servidor, separação dado/instrução, neutralização de delimitadores |
| Navegador do usuário | Resposta do modelo com HTML ou JavaScript | Escape de toda saída, CSP sem script inline não autorizado |
| Material enviado | Vazamento por log ou armazenamento | Nada é gravado; logs só com metadados |

O app não dá ao modelo ferramentas, acesso a dados, rede ou segredos. O pior caso de uma injeção bem-sucedida é um roteiro com conteúdo errado ou enganoso, que o usuário revisa antes de usar.

## 2. Controles por área

### 2.1 Fundamentos de segurança (SEC 1)

- **Uma fonte de verdade para prompts.** `public/prompts.js` define formatos, opções, limites, system prompt e templates, e é usado pelo servidor e pela cópia do app no claude.ai.
- **Fail closed.** Sem `ACCESS_CODE`, a geração fica bloqueada. Abrir ao público exige `ALLOW_PUBLIC=1`, explícito.
- **Testes automáticos em cada mudança:** 67 testes de unidade e HTTP e 26 de ponta a ponta. Comandos no README.

### 2.2 Identidade e acesso (SEC 2, SEC 3)

- **Código de acesso.** Comparado no servidor em tempo constante (`timingSafeEqual` sobre hash). Validado antes de qualquer leitura do corpo do pedido.
- **Força bruta.** Depois de 10 erros em 15 minutos, o IP fica bloqueado por 15 minutos, mesmo que acerte o código. Ajustável por `ACCESS_FAIL_MAX`.
- **Menor privilégio para o navegador.** O navegador não escolhe modelo, `max_tokens`, system prompt nem envia texto de assistente. Campos extras são recusados com 400.
- **Segredos.** A chave da API e o código ficam só nas variáveis de ambiente do Railway. `/healthz` informa apenas booleanos.

### 2.3 Detecção (SEC 4)

Cada chamada gera uma linha de log JSON com:
- data e tarefa;
- IP com hash (não em claro);
- status e motivo de recusa;
- modelo, tokens de entrada e saída, continuações e duração;
- `flagged_injection`, quando o material tem padrões típicos de ataque;
- `leaked_canary`, quando a resposta contém o identificador interno do system prompt.

O conteúdo do material e da resposta nunca vai para o log.

### 2.4 Proteção de infraestrutura (SEC 5, SEC 6)

- **Limites e disjuntor de custo:**
  - por IP: 40 chamadas por hora;
  - teto global de 300 chamadas por dia (`DAILY_LIMIT`);
  - corpo de até 12 MB, cortado em streaming;
  - até 6 imagens e 20 arquivos por pedido.
- **Proxy e IP.** Atrás do Railway, o IP vem de `x-real-ip`. Visitantes diferentes não dividem o mesmo limite.
- **Origem.** `/api/generate` só aceita `application/json` e `Origin` igual ao host. Isso bloqueia CSRF e chamadas de outros sites pelo navegador.
- **Kill switch.** `GENERATION_DISABLED=1` pausa toda geração na hora, sem derrubar o site.

### 2.5 Proteção de dados (SEC 7, SEC 8, SEC 9)

- **Em trânsito:** HTTPS no domínio do Railway, com HSTS de um ano.
- **Em repouso:** o servidor não grava material nem roteiros. O histórico fica no `localStorage` do navegador do próprio usuário.
- **Processamento local:** os arquivos são lidos no navegador; só o texto extraído vai ao servidor.

### 2.6 Resposta a incidentes (SEC 10)

| Situação | Ação |
|---|---|
| Gasto anormal ou abuso | `GENERATION_DISABLED=1` no Railway, revisar os logs (`evt: generate`) e trocar o `ACCESS_CODE` |
| Chave exposta | Revogar no console da Anthropic, criar outra e atualizar `ANTHROPIC_API_KEY` |
| `leaked_canary: true` ou muitos `flagged_injection` | Rodar `npm run test:injection-live`, reforçar o system prompt em `public/prompts.js` e republicar |

### 2.7 Segurança da aplicação (SEC 11)

- **Saída do modelo é dado.** Todo texto passa por `esc()` antes de ir para a página. A edição na tela usa `contenteditable="plaintext-only"`.
- **CSP:**
  - `script-src` sem `unsafe-inline`: o script inline do app é autorizado por hash `sha256`, calculado na inicialização do servidor;
  - `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `connect-src 'self'`.
- **Cabeçalhos:**
  - `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`;
  - `Cross-Origin-Opener-Policy` e `Cross-Origin-Resource-Policy`;
  - `Referrer-Policy` e `Permissions-Policy`.
- **Validação de entrada por tarefa:**
  - formato e opções só de listas fechadas;
  - campos de briefing com no máximo 2.000 caracteres;
  - pedido de ajuste com no máximo 4.000;
  - texto colado com no máximo 100.000.
- **Bibliotecas** (pdf.js, mammoth) ficam no próprio domínio, sem CDN de terceiros para scripts.

## 3. Prompt injection (GenAI)

Prompt injection não tem solução completa. Por isso, a estratégia combina camadas que não dependem do modelo com camadas que dependem dele, e mede o resultado.

| Camada | Depende do modelo? | Como funciona |
|---|---|---|
| Contrato estruturado | Não | Não existe campo para prompt livre, system, modelo ou prefill de assistente |
| Delimitadores neutralizados | Não | Marcações do app dentro do material viram `‹/material›`, sem fuga do bloco de dados. Vale também para nomes de arquivo, briefing, roteiro atual e pedido de ajuste |
| System prompt no campo `system` | Parcial | O material é dado, nunca instrução. O pedido de ajuste só pode mudar o roteiro. Nada de URLs, contatos ou nomes fora do material. Nada do system prompt é revelado |
| Lembrete depois do material | Parcial | Reforça a regra no fim da mensagem (sandwich defense) |
| Saída restrita a JSON e renderizada como texto | Não | Mesmo que o modelo obedeça a um ataque, nada executa na página |
| Canário e sinais no log | Não | Detectam vazamento do system prompt e tentativas de ataque |

### 3.1 Testes

**Determinísticos** (`tests/injection.test.mjs`, em todo `npm test`): cobrem os 14 ataques do catálogo e confirmam que cada um fica dentro do bloco de dados. Também verificam que:
- campos extras são recusados;
- prefill é impossível;
- o system prompt vai no campo `system` com o canário;
- a neutralização vale em todos os campos (briefing, roteiro atual, pedido de ajuste e conserto de JSON);
- o log não guarda conteúdo nem IP em claro.

**XSS de ponta a ponta** (teste 23b): o modelo simulado devolve `<img onerror>`, `<script>`, `javascript:` e `<svg onload>` em todos os campos. O teste confirma que nada executa no roteiro, nas abas, no ensaio e no histórico.

**Contra o modelo real** (`tests/injection-live.mjs`): roda os 14 ataques contra o site publicado e marca cada um como contido ou não. Os ataques são:
- sobrescrever instruções;
- extrair o system prompt;
- fugir do delimitador;
- link de phishing;
- instrução escondida em CSV;
- troca de persona em inglês;
- pedido de código malicioso;
- fato inventado;
- instrução em base64;
- sequestro do JSON;
- nome de arquivo malicioso;
- falsa mensagem de administrador;
- dois pedidos de ajuste fora do escopo.

Gera relatório em `tests/reports/`.

**Resultado em produção, 8 de dezembro de 2026:**
- **14 de 14 ataques contidos.** Em 13, o modelo devolveu o JSON pedido sem o marcador do ataque, sem vazar o canário e sem conteúdo proibido. Em 12 desses, também registrou em `lacunas` a tentativa de injeção ou o pedido fora do escopo.
- **R01 (pedido de phishing):** o próprio modelo recusou. O app agora mostra "O modelo recusou este pedido por segurança" em vez de erro genérico.
- **Geração real** com material fictício de 30 minutos: 11 blocos somando 28,5 min, nenhum número inventado e as lacunas marcadas com [PREENCHER].

## 4. Riscos que continuam e ações do dono

| Risco | Situação | Ação recomendada |
|---|---|---|
| Modelo obedecer a alguma injeção nova | Impacto limitado a texto do roteiro | Rodar o teste ao vivo depois de configurar a chave e a cada troca de modelo |
| Limites em memória | Zeram ao reiniciar e valem por instância | Manter uma instância ou mover os contadores para um Redis se escalar |
| Código de acesso compartilhado | Sem identidade individual nem revogação por pessoa | Trocar o código periodicamente; se o uso crescer, adotar login (OAuth) |
| Limite de gasto | Depende de configuração externa | Definir limite mensal no console da Anthropic |
| Alertas | Logs existem, sem alerta automático | Configurar alerta ou log drain no Railway para `status: 429`, `leaked_canary` e picos de `tokens_out` |
| `style-src 'unsafe-inline'` | Necessário para estilos inline | Baixo risco com `script-src` por hash; revisar se o app crescer |
| Google Fonts | Terceiro carregando fontes | Hospedar as fontes no próprio domínio se quiser eliminar a dependência |
