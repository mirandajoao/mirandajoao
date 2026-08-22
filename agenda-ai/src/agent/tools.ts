import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  createEvent,
  deleteEvent,
  findFreeSlots,
  listEvents,
  updateEvent,
  NotConnectedError,
} from "../calendar/google.js";
import { defaultWindow, formatRange, parseToIso } from "../calendar/datetime.js";
import { logToolCall, type User } from "../db/index.js";

/**
 * Ferramentas que mexem na agenda passam por confirmação do usuário antes de
 * executar. Leitura é livre — o custo de errar é zero.
 */
export const REQUIRES_CONFIRMATION = new Set(["create_event", "update_event", "delete_event"]);

const isoDescription =
  "Data e hora em ISO-8601 completo, no fuso do usuário (ex.: 2026-08-25T14:00:00-03:00).";

export const toolDefinitions: Anthropic.Tool[] = [
  {
    name: "list_events",
    description:
      "Lista os compromissos da agenda em um intervalo. Use para responder 'o que eu tenho hoje/amanhã/essa semana' e SEMPRE antes de alterar ou excluir algo, para obter o ID correto do evento. Sem intervalo, usa os próximos 7 dias.",
    input_schema: {
      type: "object",
      properties: {
        start: { type: "string", description: `Início do intervalo. ${isoDescription}` },
        end: { type: "string", description: `Fim do intervalo. ${isoDescription}` },
      },
    },
  },
  {
    name: "find_free_slots",
    description:
      "Encontra janelas livres de uma duração específica. Use antes de sugerir horários para um compromisso novo.",
    input_schema: {
      type: "object",
      properties: {
        duration_minutes: { type: "number", description: "Duração desejada, em minutos." },
        start: { type: "string", description: `Começo da busca. ${isoDescription}` },
        end: { type: "string", description: `Fim da busca. ${isoDescription}` },
        earliest_hour: {
          type: "number",
          description: "Hora mais cedo aceitável (0-23). Padrão 9.",
        },
        latest_hour: { type: "number", description: "Hora mais tarde aceitável (0-23). Padrão 18." },
      },
      required: ["duration_minutes"],
    },
  },
  {
    name: "create_event",
    description: "Cria um compromisso novo na agenda. Requer confirmação do usuário.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Título curto e específico." },
        start: { type: "string", description: `Início. ${isoDescription}` },
        end: { type: "string", description: `Fim. ${isoDescription}` },
        location: { type: "string", description: "Local ou link da chamada." },
        description: { type: "string", description: "Detalhes adicionais." },
        attendees: {
          type: "array",
          items: { type: "string" },
          description: "E-mails dos convidados. Só inclua se o usuário pedir explicitamente.",
        },
      },
      required: ["title", "start", "end"],
    },
  },
  {
    name: "update_event",
    description:
      "Altera um compromisso existente. Informe apenas os campos que mudam. Requer confirmação do usuário.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "ID obtido via list_events." },
        title: { type: "string" },
        start: { type: "string", description: `Novo início. ${isoDescription}` },
        end: { type: "string", description: `Novo fim. ${isoDescription}` },
        location: { type: "string" },
        description: { type: "string" },
      },
      required: ["event_id"],
    },
  },
  {
    name: "delete_event",
    description: "Exclui um compromisso. Requer confirmação do usuário.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "ID obtido via list_events." },
        title: { type: "string", description: "Título do evento, para a mensagem de confirmação." },
      },
      required: ["event_id"],
    },
  },
];

const schemas = {
  list_events: z.object({ start: z.string().optional(), end: z.string().optional() }),
  find_free_slots: z.object({
    duration_minutes: z.number().positive(),
    start: z.string().optional(),
    end: z.string().optional(),
    earliest_hour: z.number().min(0).max(23).default(9),
    latest_hour: z.number().min(1).max(24).default(18),
  }),
  create_event: z.object({
    title: z.string().min(1),
    start: z.string(),
    end: z.string(),
    location: z.string().optional(),
    description: z.string().optional(),
    attendees: z.array(z.string().email()).optional(),
  }),
  update_event: z.object({
    event_id: z.string().min(1),
    title: z.string().optional(),
    start: z.string().optional(),
    end: z.string().optional(),
    location: z.string().optional(),
    description: z.string().optional(),
  }),
  delete_event: z.object({ event_id: z.string().min(1), title: z.string().optional() }),
} as const;

/** Texto do card de confirmação mostrado no Telegram antes de escrever na agenda. */
export function describeCall(name: string, input: unknown, timezone: string): string {
  try {
    if (name === "create_event") {
      const i = schemas.create_event.parse(input);
      const when = formatRange(parseToIso(i.start, timezone), parseToIso(i.end, timezone), timezone);
      const lines = [`Criar *${i.title}*`, when];
      if (i.location) lines.push(`em ${i.location}`);
      if (i.attendees?.length) lines.push(`convidando ${i.attendees.join(", ")}`);
      return lines.join("\n");
    }
    if (name === "update_event") {
      const i = schemas.update_event.parse(input);
      const changes: string[] = [];
      if (i.title) changes.push(`título → ${i.title}`);
      if (i.start && i.end) {
        changes.push(
          `horário → ${formatRange(parseToIso(i.start, timezone), parseToIso(i.end, timezone), timezone)}`,
        );
      }
      if (i.location) changes.push(`local → ${i.location}`);
      return `Alterar compromisso:\n${changes.join("\n") || "(sem mudanças detectadas)"}`;
    }
    if (name === "delete_event") {
      const i = schemas.delete_event.parse(input);
      return `Excluir *${i.title ?? "compromisso"}* da agenda`;
    }
  } catch {
    // Fallback: melhor mostrar o JSON cru do que travar a confirmação.
  }
  return `Executar ${name}:\n${JSON.stringify(input, null, 2)}`;
}

export interface ToolOutcome {
  content: string;
  googleEventId: string | null;
}

export async function executeTool(user: User, name: string, input: unknown): Promise<ToolOutcome> {
  try {
    const outcome = await dispatch(user, name, input);
    await logToolCall(user.telegramId, name, input, outcome.googleEventId);
    return outcome;
  } catch (err) {
    if (err instanceof NotConnectedError) {
      return {
        content: "ERRO: a agenda do Google ainda não foi conectada. Peça ao usuário para rodar /conectar.",
        googleEventId: null,
      };
    }
    if (err instanceof z.ZodError) {
      const detail = err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      return { content: `ERRO: argumentos inválidos (${detail}).`, googleEventId: null };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { content: `ERRO: ${message}`, googleEventId: null };
  }
}

async function dispatch(user: User, name: string, rawInput: unknown): Promise<ToolOutcome> {
  const tz = user.timezone;

  switch (name) {
    case "list_events": {
      const input = schemas.list_events.parse(rawInput);
      const window = defaultWindow(tz);
      const events = await listEvents(
        user,
        input.start ? parseToIso(input.start, tz) : window.timeMin,
        input.end ? parseToIso(input.end, tz) : window.timeMax,
      );
      if (events.length === 0) {
        return { content: "Nenhum compromisso nesse intervalo.", googleEventId: null };
      }
      const lines = events.map((e) => {
        const when = e.allDay ? `${e.start} (dia inteiro)` : formatRange(e.start, e.end, tz);
        const extra = [e.location, e.recurring ? "recorrente" : null].filter(Boolean).join(", ");
        return `- [${e.id}] ${when} — ${e.title}${extra ? ` (${extra})` : ""}`;
      });
      return { content: lines.join("\n"), googleEventId: null };
    }

    case "find_free_slots": {
      const input = schemas.find_free_slots.parse(rawInput);
      const window = defaultWindow(tz);
      const slots = await findFreeSlots(user, {
        timeMin: input.start ? parseToIso(input.start, tz) : window.timeMin,
        timeMax: input.end ? parseToIso(input.end, tz) : window.timeMax,
        durationMinutes: input.duration_minutes,
        timezone: tz,
        earliestHour: input.earliest_hour,
        latestHour: input.latest_hour,
      });
      if (slots.length === 0) {
        return { content: "Nenhuma janela livre com essa duração no intervalo.", googleEventId: null };
      }
      return {
        content: slots.map((s) => `- ${formatRange(s.start, s.end, tz)}`).join("\n"),
        googleEventId: null,
      };
    }

    case "create_event": {
      const input = schemas.create_event.parse(rawInput);
      const event = await createEvent(user, {
        title: input.title,
        start: parseToIso(input.start, tz),
        end: parseToIso(input.end, tz),
        timezone: tz,
        ...(input.location ? { location: input.location } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.attendees ? { attendees: input.attendees } : {}),
      });
      return {
        content: `Criado: [${event.id}] ${formatRange(event.start, event.end, tz)} — ${event.title}`,
        googleEventId: event.id,
      };
    }

    case "update_event": {
      const input = schemas.update_event.parse(rawInput);
      const event = await updateEvent(user, input.event_id, {
        timezone: tz,
        ...(input.title ? { title: input.title } : {}),
        ...(input.start ? { start: parseToIso(input.start, tz) } : {}),
        ...(input.end ? { end: parseToIso(input.end, tz) } : {}),
        ...(input.location ? { location: input.location } : {}),
        ...(input.description ? { description: input.description } : {}),
      });
      return {
        content: `Atualizado: [${event.id}] ${formatRange(event.start, event.end, tz)} — ${event.title}`,
        googleEventId: event.id,
      };
    }

    case "delete_event": {
      const input = schemas.delete_event.parse(rawInput);
      await deleteEvent(user, input.event_id);
      return { content: `Excluído: ${input.title ?? input.event_id}`, googleEventId: input.event_id };
    }

    default:
      return { content: `ERRO: ferramenta desconhecida "${name}".`, googleEventId: null };
  }
}
