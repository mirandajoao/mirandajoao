# agenda-ai

Assistente pessoal de agenda: um bot de Telegram que conversa com o seu Google
Calendar. Você escreve *"marca almoço com a Ana sexta ao meio-dia"* e ele marca —
depois de te mostrar um botão de confirmação.

Feito para uso pessoal (um usuário, uma agenda), não como SaaS.

```
Telegram  ──►  agente (Claude + tool-calling)  ──►  Google Calendar
   ▲                      │
   └──── confirmação ◄────┘   (toda escrita passa por aqui)
```

## O que já funciona

- Perguntar a agenda em português: *"o que eu tenho amanhã?"*, *"tô livre quinta à tarde?"*
- Criar, alterar e excluir compromissos — sempre com confirmação por botão
- Achar janelas livres: *"quando eu tenho 2h essa semana?"*
- Mandar uma foto (cartaz, print de convite) e o agente extrai o compromisso
- Memória de conversa: *"marca essa reunião"* logo depois de listar funciona

Ainda não: áudio, eventos recorrentes (só a ocorrência individual), múltiplos
calendários, lembretes proativos. Veja o roadmap no fim.

## Como rodar

Você vai precisar de Node 20+, um Postgres e três credenciais.

### 1. Bot do Telegram

Fale com o [@BotFather](https://t.me/BotFather), mande `/newbot`, guarde o token.
Depois fale com o [@userinfobot](https://t.me/userinfobot) para descobrir o seu ID
numérico — ele vai na allowlist.

### 2. Google Calendar

No [Google Cloud Console](https://console.cloud.google.com/):

1. Crie um projeto e ative a **Google Calendar API**.
2. Em *OAuth consent screen*, escolha **External** e deixe em **Testing** —
   adicione o seu e-mail como test user. Nesse modo você não precisa passar pela
   verificação do Google, que é o que trava a maioria dos projetos pessoais.
3. Em *Credentials* → *Create credentials* → *OAuth client ID* → **Web application**.
4. Em *Authorized redirect URIs*, cadastre exatamente o seu `OAUTH_REDIRECT_URI`
   (em desenvolvimento, `http://localhost:3000/oauth/callback`).

### 3. Claude

Uma API key em [console.anthropic.com](https://console.anthropic.com).

### 4. Subir

```bash
cp .env.example .env      # preencha tudo
openssl rand -hex 32      # cole em ENCRYPTION_KEY
npm install
npm run migrate           # cria as tabelas
npm run dev
```

No Telegram: `/start` → `/conectar` → abra o link → autorize. Pronto.

## Comandos

| Comando | O que faz |
|---|---|
| `/start` | Status da conexão e exemplos |
| `/conectar` | Gera o link de autorização do Google (vale 10 min) |
| `/desconectar` | Apaga as credenciais do banco |
| `/fuso America/Sao_Paulo` | Troca o fuso horário |
| `/limpar` | Apaga o histórico da conversa (não mexe na agenda) |

## Como está organizado

```
src/
├── config.ts            env validado com zod + allowlist do Telegram
├── agent/
│   ├── prompt.ts        system prompt (parte estável | contexto temporal)
│   ├── tools.ts         definição das 5 ferramentas + execução e validação
│   └── run.ts           loop de tool-calling com portão de confirmação
├── calendar/
│   ├── google.ts        OAuth, CRUD de eventos, freebusy
│   └── datetime.ts      tudo que envolve fuso horário
├── auth/oauth.ts        servidor do callback do OAuth (Fastify)
├── telegram/bot.ts      handlers do grammY
└── db/                  Postgres: usuários, histórico, auditoria
```

## Decisões que valem explicar

**O modelo nunca calcula data.** Ele recebe o "agora" já resolvido no fuso do
usuário (`datetime.ts:temporalContext`) e devolve ISO-8601 completo. Data sem
offset é interpretada no fuso do usuário, nunca em UTC — senão tudo é agendado
3 horas adiantado.

**Toda escrita passa por confirmação.** `run.ts` interrompe o loop quando o
modelo pede `create_event`/`update_event`/`delete_event`, guarda o estado e
manda os botões. O `resumeAgent` retoma de onde parou. Cancelar também devolve
um `tool_result` — deixar um `tool_use` sem resposta faz a próxima requisição
falhar com 400.

**Uma ferramenta por vez** (`disable_parallel_tool_use`). Chamadas paralelas
obrigariam a confirmar um lote de escritas de uma vez; o ganho de latência num
chat é irrelevante.

**Allowlist fail-closed.** Um bot de Telegram é alcançável por qualquer um que
descubra o handle, e este agente escreve na sua agenda. `ALLOWED_TELEGRAM_USER_IDS`
vazio recusa todo mundo.

**Refresh token cifrado em repouso** (AES-256-GCM). Ele não expira: quem o tem,
tem sua agenda para sempre.

**Corte de histórico com cuidado.** `trimHistory` nunca corta no meio de um par
`tool_use`/`tool_result` — a API rejeita.

## Custo

Cada mensagem gasta de 2 a 4 chamadas ao modelo (o loop de ferramentas), com um
prompt de ~1.5k tokens. Em uso pessoal normal isso dá alguns dólares por mês.
Para reduzir: troque `ANTHROPIC_MODEL` por `claude-sonnet-5` no `.env`.

> Nota: o `output_config.effort` e o parâmetro `fallbacks` (fallback de recusa)
> ainda não existem nos tipos do `@anthropic-ai/sdk@0.70`. Quando atualizar o
> SDK, dá para ligar os dois em `src/agent/run.ts`.

## Roadmap

- [x] **Fase 1** — leitura da agenda por chat
- [x] **Fase 2** — escrita com confirmação
- [x] **Fase 3a** — imagem → evento
- [ ] **Fase 3b** — áudio (transcrição via STT antes de entrar no agente)
- [ ] **Fase 3c** — eventos recorrentes (RRULE) e múltiplos calendários
- [ ] **Fase 4** — proativo: briefing diário, detecção de conflito, "saia 20 min
      antes por causa do trânsito". Precisa de um job runner (pg-boss) e de
      `syncToken`/watch channels para reagir a mudanças feitas no Google Agenda
- [ ] **Fase 5** — app próprio (Expo) reaproveitando este backend
