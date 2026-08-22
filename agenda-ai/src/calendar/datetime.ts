import { DateTime } from "luxon";

/**
 * Datas são o ponto onde agentes de agenda erram mais. A regra aqui é simples:
 * o modelo NUNCA calcula data. Ele recebe o "agora" já resolvido no fuso do
 * usuário e devolve ISO-8601 completo; estas funções validam e formatam.
 */

export function now(timezone: string): DateTime {
  return DateTime.now().setZone(timezone);
}

/** Contexto temporal injetado no system prompt a cada requisição. */
export function temporalContext(timezone: string): string {
  const n = now(timezone);
  return [
    `Agora: ${n.toISO()} (${n.setLocale("pt-BR").toFormat("cccc, d 'de' LLLL 'de' yyyy, HH:mm")})`,
    `Fuso do usuário: ${timezone}`,
    `Hoje é ${n.setLocale("pt-BR").toFormat("cccc")}. Amanhã é ${n.plus({ days: 1 }).setLocale("pt-BR").toFormat("cccc, dd/MM")}.`,
  ].join("\n");
}

/**
 * Aceita o que o modelo mandou e devolve um ISO absoluto. Se vier sem offset
 * (ex.: "2026-08-25T14:00"), interpreta no fuso do usuário — nunca em UTC, que
 * é o erro clássico de agendar tudo 3 horas adiantado.
 */
export function parseToIso(input: string, timezone: string): string {
  const dt = DateTime.fromISO(input, { zone: timezone, setZone: true });
  if (!dt.isValid) {
    throw new Error(`Data/hora inválida: "${input}" (${dt.invalidReason ?? "formato desconhecido"})`);
  }
  return dt.toISO()!;
}

/** "seg, 25/08 14:00–15:00" — formato compacto para caber no chat. */
export function formatRange(startIso: string, endIso: string, timezone: string): string {
  const start = DateTime.fromISO(startIso).setZone(timezone).setLocale("pt-BR");
  const end = DateTime.fromISO(endIso).setZone(timezone).setLocale("pt-BR");
  const sameDay = start.hasSame(end, "day");
  return sameDay
    ? `${start.toFormat("ccc, dd/MM HH:mm")}–${end.toFormat("HH:mm")}`
    : `${start.toFormat("ccc, dd/MM HH:mm")} → ${end.toFormat("ccc, dd/MM HH:mm")}`;
}

/** Janela padrão quando o usuário não delimita ("o que eu tenho essa semana?"). */
export function defaultWindow(timezone: string): { timeMin: string; timeMax: string } {
  const n = now(timezone);
  return {
    timeMin: n.startOf("day").toISO()!,
    timeMax: n.plus({ days: 7 }).endOf("day").toISO()!,
  };
}
