import pg from "pg";
import { config } from "../config.js";
import { decrypt, encrypt } from "./crypto.js";
import type Anthropic from "@anthropic-ai/sdk";

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL });

export interface User {
  telegramId: number;
  timezone: string;
  googleRefreshToken: string | null;
  googleEmail: string | null;
}

interface UserRow {
  telegram_id: string;
  timezone: string;
  google_refresh_enc: string | null;
  google_email: string | null;
}

function toUser(row: UserRow): User {
  return {
    telegramId: Number(row.telegram_id),
    timezone: row.timezone,
    googleRefreshToken: row.google_refresh_enc ? decrypt(row.google_refresh_enc) : null,
    googleEmail: row.google_email,
  };
}

/** Cria o usuário na primeira mensagem e devolve o estado atual. */
export async function ensureUser(telegramId: number): Promise<User> {
  const { rows } = await pool.query<UserRow>(
    `insert into users (telegram_id, timezone)
          values ($1, $2)
     on conflict (telegram_id) do update set telegram_id = excluded.telegram_id
       returning telegram_id, timezone, google_refresh_enc, google_email`,
    [telegramId, config.DEFAULT_TIMEZONE],
  );
  return toUser(rows[0]!);
}

export async function saveGoogleCredentials(
  telegramId: number,
  refreshToken: string,
  email: string | null,
): Promise<void> {
  await pool.query(
    `update users set google_refresh_enc = $2, google_email = $3 where telegram_id = $1`,
    [telegramId, encrypt(refreshToken), email],
  );
}

export async function setTimezone(telegramId: number, timezone: string): Promise<void> {
  await pool.query(`update users set timezone = $2 where telegram_id = $1`, [telegramId, timezone]);
}

export async function disconnectGoogle(telegramId: number): Promise<void> {
  await pool.query(
    `update users set google_refresh_enc = null, google_email = null where telegram_id = $1`,
    [telegramId],
  );
}

/**
 * Histórico da conversa. Guardamos o array messages[] cru da API do Claude —
 * inclusive os blocos tool_use/tool_result, que precisam voltar intactos para
 * o modelo entender o que ele já fez.
 */
const MAX_TURNS = 24;

export async function loadHistory(telegramId: number): Promise<Anthropic.MessageParam[]> {
  const { rows } = await pool.query<{ messages: Anthropic.MessageParam[] }>(
    `select messages from conversations where telegram_id = $1`,
    [telegramId],
  );
  return rows[0]?.messages ?? [];
}

export async function saveHistory(
  telegramId: number,
  messages: Anthropic.MessageParam[],
): Promise<void> {
  await pool.query(
    `insert into conversations (telegram_id, messages, updated_at)
          values ($1, $2::jsonb, now())
     on conflict (telegram_id) do update set messages = excluded.messages, updated_at = now()`,
    [telegramId, JSON.stringify(trimHistory(messages))],
  );
}

export async function clearHistory(telegramId: number): Promise<void> {
  await pool.query(`delete from conversations where telegram_id = $1`, [telegramId]);
}

/**
 * Corta o histórico sem quebrar pares tool_use/tool_result: uma mensagem de
 * assistant com tool_use TEM que ser seguida pelos results correspondentes, e
 * um corte no meio do par faz a API devolver 400.
 */
function trimHistory(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  if (messages.length <= MAX_TURNS) return messages;

  let start = messages.length - MAX_TURNS;
  while (start < messages.length && !isCleanBoundary(messages[start]!)) {
    start++;
  }
  return messages.slice(start);
}

/** Um corte só é seguro imediatamente antes de um turno de user sem tool_result. */
function isCleanBoundary(message: Anthropic.MessageParam): boolean {
  if (message.role !== "user") return false;
  if (typeof message.content === "string") return true;
  return !message.content.some((block) => block.type === "tool_result");
}

export async function logToolCall(
  telegramId: number,
  tool: string,
  input: unknown,
  googleEventId: string | null,
): Promise<void> {
  await pool.query(
    `insert into tool_calls (telegram_id, tool, input, google_event_id) values ($1, $2, $3::jsonb, $4)`,
    [telegramId, tool, JSON.stringify(input), googleEventId],
  );
}
