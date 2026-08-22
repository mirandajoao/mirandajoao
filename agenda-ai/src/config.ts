import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN é obrigatório"),
  ALLOWED_TELEGRAM_USER_IDS: z.string().default(""),

  ANTHROPIC_API_KEY: z.string().min(1, "ANTHROPIC_API_KEY é obrigatório"),
  ANTHROPIC_MODEL: z.string().default("claude-opus-5"),

  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  OAUTH_REDIRECT_URI: z.string().url(),

  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().default(3000),
  DEFAULT_TIMEZONE: z.string().default("America/Sao_Paulo"),

  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "ENCRYPTION_KEY precisa ter 32 bytes em hex (openssl rand -hex 32)"),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
  throw new Error(`Configuração inválida (verifique o seu .env):\n${issues}`);
}

export const config = parsed.data;

/**
 * Allowlist explícita. Um bot de Telegram é público por natureza: qualquer
 * pessoa que descubra o @handle consegue mandar mensagem. Como este agente tem
 * acesso de escrita à sua agenda, o padrão é fail-closed — lista vazia recusa
 * todo mundo.
 */
export const allowedTelegramIds = new Set(
  config.ALLOWED_TELEGRAM_USER_IDS.split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);

export function isAllowed(telegramId: number | undefined): boolean {
  return telegramId !== undefined && allowedTelegramIds.has(String(telegramId));
}
