import { google, type calendar_v3 } from "googleapis";
import { DateTime } from "luxon";
import { config } from "../config.js";
import type { User } from "../db/index.js";

/**
 * calendar.events dá leitura e escrita nos eventos sem permitir apagar
 * calendários inteiros; userinfo.email é só para mostrar qual conta conectou.
 */
export const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
];

export function makeOAuthClient() {
  return new google.auth.OAuth2(
    config.GOOGLE_CLIENT_ID,
    config.GOOGLE_CLIENT_SECRET,
    config.OAUTH_REDIRECT_URI,
  );
}

/**
 * access_type=offline + prompt=consent é o que garante o refresh token. Sem os
 * dois, o Google devolve refresh token só na primeiríssima autorização e você
 * descobre isso quando o access token expira em 1 hora e nada mais funciona.
 */
export function buildAuthUrl(state: string): string {
  return makeOAuthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
    state,
  });
}

export async function exchangeCode(code: string): Promise<{ refreshToken: string; email: string | null }> {
  const client = makeOAuthClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      "O Google não devolveu refresh token. Revogue o acesso em myaccount.google.com/permissions e conecte de novo.",
    );
  }
  client.setCredentials(tokens);
  const { data } = await google.oauth2({ version: "v2", auth: client }).userinfo.get();
  return { refreshToken: tokens.refresh_token, email: data.email ?? null };
}

function clientFor(user: User): calendar_v3.Calendar {
  if (!user.googleRefreshToken) {
    throw new NotConnectedError();
  }
  const auth = makeOAuthClient();
  auth.setCredentials({ refresh_token: user.googleRefreshToken });
  return google.calendar({ version: "v3", auth });
}

export class NotConnectedError extends Error {
  constructor() {
    super("Agenda do Google ainda não conectada.");
    this.name = "NotConnectedError";
  }
}

/** Formato normalizado — é isto que o modelo vê, não o objeto cru do Google. */
export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  attendees?: string[];
  description?: string;
  recurring: boolean;
}

function normalize(event: calendar_v3.Schema$Event): CalendarEvent {
  const allDay = Boolean(event.start?.date);
  return {
    id: event.id!,
    title: event.summary ?? "(sem título)",
    start: event.start?.dateTime ?? event.start?.date ?? "",
    end: event.end?.dateTime ?? event.end?.date ?? "",
    allDay,
    ...(event.location ? { location: event.location } : {}),
    ...(event.attendees?.length
      ? { attendees: event.attendees.map((a) => a.email!).filter(Boolean) }
      : {}),
    ...(event.description ? { description: event.description.slice(0, 500) } : {}),
    recurring: Boolean(event.recurringEventId ?? event.recurrence),
  };
}

export async function listEvents(
  user: User,
  timeMin: string,
  timeMax: string,
): Promise<CalendarEvent[]> {
  const { data } = await clientFor(user).events.list({
    calendarId: "primary",
    timeMin,
    timeMax,
    singleEvents: true, // expande recorrências em ocorrências individuais
    orderBy: "startTime",
    maxResults: 50,
  });
  return (data.items ?? []).map(normalize);
}

export interface EventInput {
  title: string;
  start: string;
  end: string;
  location?: string;
  description?: string;
  attendees?: string[];
  timezone: string;
}

function toGoogleEvent(input: Partial<EventInput>): calendar_v3.Schema$Event {
  const event: calendar_v3.Schema$Event = {};
  if (input.title !== undefined) event.summary = input.title;
  if (input.location !== undefined) event.location = input.location;
  if (input.description !== undefined) event.description = input.description;
  if (input.attendees !== undefined) {
    event.attendees = input.attendees.map((email) => ({ email }));
  }
  if (input.start !== undefined) {
    event.start = { dateTime: input.start, timeZone: input.timezone };
  }
  if (input.end !== undefined) {
    event.end = { dateTime: input.end, timeZone: input.timezone };
  }
  return event;
}

export async function createEvent(user: User, input: EventInput): Promise<CalendarEvent> {
  const { data } = await clientFor(user).events.insert({
    calendarId: "primary",
    requestBody: toGoogleEvent(input),
    sendUpdates: input.attendees?.length ? "all" : "none",
  });
  return normalize(data);
}

export async function updateEvent(
  user: User,
  eventId: string,
  patch: Partial<EventInput> & { timezone: string },
): Promise<CalendarEvent> {
  const { data } = await clientFor(user).events.patch({
    calendarId: "primary",
    eventId,
    requestBody: toGoogleEvent(patch),
  });
  return normalize(data);
}

export async function deleteEvent(user: User, eventId: string): Promise<void> {
  await clientFor(user).events.delete({ calendarId: "primary", eventId });
}

export interface FreeSlot {
  start: string;
  end: string;
}

/**
 * Busca janelas livres via freebusy (mais barato e mais correto que listar
 * eventos e subtrair na mão — o freebusy já considera calendários secundários
 * e eventos onde você recusou).
 */
export async function findFreeSlots(
  user: User,
  opts: {
    timeMin: string;
    timeMax: string;
    durationMinutes: number;
    timezone: string;
    earliestHour: number;
    latestHour: number;
  },
): Promise<FreeSlot[]> {
  const { data } = await clientFor(user).freebusy.query({
    requestBody: {
      timeMin: opts.timeMin,
      timeMax: opts.timeMax,
      timeZone: opts.timezone,
      items: [{ id: "primary" }],
    },
  });

  const busy = (data.calendars?.["primary"]?.busy ?? []).map((b) => ({
    start: DateTime.fromISO(b.start!).setZone(opts.timezone),
    end: DateTime.fromISO(b.end!).setZone(opts.timezone),
  }));

  const slots: FreeSlot[] = [];
  const windowEnd = DateTime.fromISO(opts.timeMax).setZone(opts.timezone);
  let cursor = DateTime.fromISO(opts.timeMin).setZone(opts.timezone);

  while (cursor < windowEnd && slots.length < 10) {
    // Respeita o horário útil: fora da janela, pula para a abertura seguinte.
    if (cursor.hour < opts.earliestHour) {
      cursor = cursor.set({ hour: opts.earliestHour, minute: 0, second: 0, millisecond: 0 });
      continue;
    }
    if (cursor.hour >= opts.latestHour) {
      cursor = cursor
        .plus({ days: 1 })
        .set({ hour: opts.earliestHour, minute: 0, second: 0, millisecond: 0 });
      continue;
    }

    const candidateEnd = cursor.plus({ minutes: opts.durationMinutes });
    const dayLimit = cursor.set({ hour: opts.latestHour, minute: 0, second: 0, millisecond: 0 });

    if (candidateEnd > dayLimit) {
      cursor = cursor
        .plus({ days: 1 })
        .set({ hour: opts.earliestHour, minute: 0, second: 0, millisecond: 0 });
      continue;
    }

    const conflict = busy.find((b) => b.start < candidateEnd && b.end > cursor);
    if (conflict) {
      cursor = conflict.end;
      continue;
    }

    slots.push({ start: cursor.toISO()!, end: candidateEnd.toISO()! });
    cursor = candidateEnd;
  }

  return slots;
}
