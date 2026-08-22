create table if not exists users (
  telegram_id        bigint primary key,
  timezone           text        not null default 'America/Sao_Paulo',
  google_refresh_enc text,        -- refresh token cifrado (AES-256-GCM)
  google_email       text,
  created_at         timestamptz not null default now()
);

-- Histórico da conversa com o agente, no formato messages[] da API do Claude.
create table if not exists conversations (
  telegram_id bigint      primary key references users (telegram_id) on delete cascade,
  messages    jsonb       not null default '[]'::jsonb,
  updated_at  timestamptz not null default now()
);

-- Trilha de auditoria: toda escrita na agenda fica registrada. Serve para
-- depurar "por que o agente criou isso?" e para desfazer na mão se precisar.
create table if not exists tool_calls (
  id              bigserial   primary key,
  telegram_id     bigint      not null references users (telegram_id) on delete cascade,
  tool            text        not null,
  input           jsonb       not null,
  google_event_id text,
  created_at      timestamptz not null default now()
);

create index if not exists tool_calls_user_time_idx on tool_calls (telegram_id, created_at desc);
