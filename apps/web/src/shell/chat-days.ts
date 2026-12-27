import { localDay } from '../lib/day.ts';

const OPEN_QUESTION_MS = 60 * 60 * 1000;

export const currentDay = () => localDay(new Date());

type Turn = { status: string; question?: string | null; startedAt: string };

/**
 * The question a new message answers: the last turn's, and only for an hour. An older one stays a question on the page,
 * but a message days later is a new request (2026-12-27: it was read as the answer to a question of three days before).
 */
export function openQuestion<T extends Turn>(turns: readonly T[], now = Date.now()): T | undefined {
  const last = turns.at(-1);
  if (last?.status !== 'clarification' || !last.question) return undefined;
  return now - new Date(last.startedAt).getTime() < OPEN_QUESTION_MS ? last : undefined;
}

/** The day to write above a turn: when the day changes, and above the first turn unless it is from today. */
export function dayAbove(turns: readonly Turn[], index: number, today: string): string | undefined {
  const turn = turns[index];
  if (!turn) return undefined;
  const day = localDay(new Date(turn.startedAt));
  const before = turns[index - 1];
  return day === (before ? localDay(new Date(before.startedAt)) : today) ? undefined : day;
}
