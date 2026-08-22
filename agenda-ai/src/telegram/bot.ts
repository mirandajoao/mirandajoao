import { Bot, InlineKeyboard, type Context } from "grammy";
import type Anthropic from "@anthropic-ai/sdk";
import { DateTime } from "luxon";
import { config, isAllowed } from "../config.js";
import { connectUrlFor } from "../auth/oauth.js";
import {
  clearHistory,
  disconnectGoogle,
  ensureUser,
  loadHistory,
  saveHistory,
  setTimezone,
} from "../db/index.js";
import { resumeAgent, runAgent, type AgentOutcome, type PendingCall } from "../agent/run.js";

/**
 * Confirmações pendentes vivem em memória: duram segundos e um restart do
 * processo só custa ao usuário repetir o pedido. Se um dia o bot rodar em mais
 * de uma instância, isto vira uma tabela.
 */
interface Pending {
  telegramId: number;
  pending: PendingCall;
  messages: Anthropic.MessageParam[];
  createdAt: number;
}

const pendingCalls = new Map<string, Pending>();
const PENDING_TTL_MS = 15 * 60 * 1000;

function stashPending(entry: Omit<Pending, "createdAt">): string {
  const id = Math.random().toString(36).slice(2, 10);
  pendingCalls.set(id, { ...entry, createdAt: Date.now() });
  for (const [key, value] of pendingCalls) {
    if (Date.now() - value.createdAt > PENDING_TTL_MS) pendingCalls.delete(key);
  }
  return id;
}

/**
 * O modelo escreve markdown leve, mas basta um `_` solto num título de evento
 * para o Telegram devolver 400 e a resposta sumir. Tenta formatado, cai para
 * texto puro.
 */
async function send(ctx: Context, text: string, keyboard?: InlineKeyboard): Promise<void> {
  for (const chunk of chunkText(text, 4000)) {
    try {
      await ctx.reply(chunk, { parse_mode: "Markdown", reply_markup: keyboard });
    } catch {
      await ctx.reply(chunk, { reply_markup: keyboard });
    }
  }
}

function chunkText(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

async function deliver(ctx: Context, telegramId: number, outcome: AgentOutcome): Promise<void> {
  if (outcome.type === "reply") {
    await saveHistory(telegramId, outcome.messages);
    await send(ctx, outcome.text);
    return;
  }

  // Não salvamos o histórico aqui: ele fica preso no stash até o usuário
  // decidir, porque termina num tool_use sem tool_result correspondente.
  const id = stashPending({ telegramId, pending: outcome.pending, messages: outcome.messages });
  const keyboard = new InlineKeyboard()
    .text("✅ Confirmar", `ok:${id}`)
    .text("✖️ Cancelar", `no:${id}`);
  await send(ctx, outcome.description, keyboard);
}

export function createBot(): Bot {
  const bot = new Bot(config.TELEGRAM_BOT_TOKEN);

  // Porteiro. Roda antes de qualquer handler.
  bot.use(async (ctx, next) => {
    if (!isAllowed(ctx.from?.id)) {
      if (ctx.from) {
        await ctx.reply(
          `Este bot é pessoal e você não está na lista de acesso.\nSeu ID do Telegram é ${ctx.from.id}.`,
        );
      }
      return;
    }
    await next();
  });

  bot.command("start", async (ctx) => {
    const user = await ensureUser(ctx.from!.id);
    const status = user.googleRefreshToken
      ? `Agenda conectada (${user.googleEmail}).`
      : "Agenda ainda não conectada — use /conectar.";
    await send(
      ctx,
      [
        "Sou seu assistente de agenda.",
        "",
        status,
        `Fuso: ${user.timezone}`,
        "",
        "Fale comigo em português normal:",
        "_o que eu tenho amanhã?_",
        "_marca almoço com a Ana sexta ao meio-dia_",
        "_quando eu tenho 2h livres essa semana?_",
        "",
        "Comandos: /conectar, /desconectar, /fuso, /limpar",
      ].join("\n"),
    );
  });

  bot.command("conectar", async (ctx) => {
    await ensureUser(ctx.from!.id);
    const url = connectUrlFor(ctx.from!.id);
    await ctx.reply(
      `Abra este link para autorizar o acesso à sua agenda (vale por 10 minutos):\n\n${url}`,
      { link_preview_options: { is_disabled: true } },
    );
  });

  bot.command("desconectar", async (ctx) => {
    await disconnectGoogle(ctx.from!.id);
    await ctx.reply(
      "Credenciais removidas daqui. Para revogar de vez, vá em myaccount.google.com/permissions.",
    );
  });

  bot.command("fuso", async (ctx) => {
    const tz = ctx.match.trim();
    if (!tz) {
      const user = await ensureUser(ctx.from!.id);
      await ctx.reply(`Fuso atual: ${user.timezone}\nPara mudar: /fuso America/Sao_Paulo`);
      return;
    }
    if (!DateTime.now().setZone(tz).isValid) {
      await ctx.reply(`"${tz}" não é um fuso IANA válido. Exemplo: America/Sao_Paulo`);
      return;
    }
    await setTimezone(ctx.from!.id, tz);
    await ctx.reply(`Fuso atualizado para ${tz}.`);
  });

  bot.command("limpar", async (ctx) => {
    await clearHistory(ctx.from!.id);
    await ctx.reply("Histórico da conversa apagado. Sua agenda não foi tocada.");
  });

  bot.on("callback_query:data", async (ctx) => {
    const [action, id] = ctx.callbackQuery.data.split(":");
    const entry = id ? pendingCalls.get(id) : undefined;

    if (!entry || entry.telegramId !== ctx.from.id) {
      await ctx.answerCallbackQuery("Essa confirmação expirou.");
      return;
    }
    pendingCalls.delete(id!);

    const approved = action === "ok";
    await ctx.answerCallbackQuery(approved ? "Confirmado" : "Cancelado");
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

    const user = await ensureUser(entry.telegramId);
    await ctx.replyWithChatAction("typing");
    const outcome = await resumeAgent(user, entry.messages, entry.pending, approved);
    await deliver(ctx, entry.telegramId, outcome);
  });

  bot.on("message:voice", async (ctx) => {
    await ctx.reply(
      "Áudio ainda não — só texto e imagem por enquanto. (Transcrição está na fase 3 do roadmap.)",
    );
  });

  bot.on("message:photo", async (ctx) => {
    const user = await ensureUser(ctx.from.id);
    await ctx.replyWithChatAction("typing");

    // A maior resolução é a última do array.
    const photo = ctx.message.photo.at(-1)!;
    const file = await ctx.api.getFile(photo.file_id);
    const url = `https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
    const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());

    const content: Anthropic.ContentBlockParam[] = [
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: bytes.toString("base64") },
      },
      {
        type: "text",
        text:
          ctx.message.caption ??
          "Extraia o compromisso desta imagem e me proponha o agendamento.",
      },
    ];

    const outcome = await runAgent(user, await loadHistory(ctx.from.id), content);
    await deliver(ctx, ctx.from.id, outcome);
  });

  bot.on("message:text", async (ctx) => {
    const user = await ensureUser(ctx.from.id);
    await ctx.replyWithChatAction("typing");
    const outcome = await runAgent(user, await loadHistory(ctx.from.id), [
      { type: "text", text: ctx.message.text },
    ]);
    await deliver(ctx, ctx.from.id, outcome);
  });

  bot.catch(async ({ ctx, error }) => {
    console.error("Erro no handler:", error);
    await ctx.reply("Deu ruim aqui do meu lado. Tenta de novo?").catch(() => {});
  });

  return bot;
}
