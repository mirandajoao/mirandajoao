import { createHmac, timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import { config } from "../config.js";
import { buildAuthUrl, exchangeCode } from "../calendar/google.js";
import { saveGoogleCredentials } from "../db/index.js";

const STATE_TTL_MS = 10 * 60 * 1000;

/**
 * O state carrega o telegram_id e vai assinado. Sem assinatura, qualquer um que
 * abrisse o callback com um state forjado conseguiria plugar a própria conta do
 * Google no ID de outra pessoa — ou pior, o contrário.
 */
function signState(telegramId: number): string {
  const payload = `${telegramId}.${Date.now()}`;
  const mac = createHmac("sha256", config.ENCRYPTION_KEY).update(payload).digest("base64url");
  return `${Buffer.from(payload).toString("base64url")}.${mac}`;
}

function verifyState(state: string): number {
  const [payloadPart, macPart] = state.split(".");
  if (!payloadPart || !macPart) throw new Error("state malformado");

  const payload = Buffer.from(payloadPart, "base64url").toString("utf8");
  const expected = createHmac("sha256", config.ENCRYPTION_KEY).update(payload).digest("base64url");

  const given = Buffer.from(macPart);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    throw new Error("assinatura do state inválida");
  }

  const [idPart, tsPart] = payload.split(".");
  const issuedAt = Number(tsPart);
  if (!idPart || !Number.isFinite(issuedAt) || Date.now() - issuedAt > STATE_TTL_MS) {
    throw new Error("link de conexão expirado");
  }
  return Number(idPart);
}

export function connectUrlFor(telegramId: number): string {
  return buildAuthUrl(signState(telegramId));
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.5rem;line-height:1.6}
h1{font-size:1.25rem}p{color:#555}</style>
<h1>${title}</h1><p>${body}</p>`;
}

export async function startOAuthServer() {
  const app = Fastify({ logger: false });

  app.get("/health", async () => ({ ok: true }));

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/oauth/callback",
    async (request, reply) => {
      const { code, state, error } = request.query;

      if (error) {
        return reply.type("text/html").send(page("Conexão cancelada", `O Google retornou: ${error}`));
      }
      if (!code || !state) {
        return reply.code(400).type("text/html").send(page("Requisição inválida", "Faltou code ou state."));
      }

      try {
        const telegramId = verifyState(state);
        const { refreshToken, email } = await exchangeCode(code);
        await saveGoogleCredentials(telegramId, refreshToken, email);
        return reply
          .type("text/html")
          .send(page("Agenda conectada", `Conta <b>${email ?? "Google"}</b> vinculada. Pode voltar para o Telegram.`));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(400).type("text/html").send(page("Não deu certo", message));
      }
    },
  );

  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  return app;
}
