import { getDb, getSettings } from "../../db";
import { getAmcClient } from "../amc";
import { runPollExclusive, type PollSummary } from "./runPoll";
import { run70mmExclusive, type SeventyMmSummary } from "./run70mm";

/** Runs a poll with the app's real DB and AMC client. */
export function pollNow(): Promise<PollSummary> {
  return runPollExclusive({ db: getDb(), client: getAmcClient() });
}

/** True when the configured interval has passed since the last poll. */
export function pollIsDue(now = new Date()): boolean {
  const cfg = getSettings(getDb());
  if (!cfg.lastPollAt) return true;
  return now.getTime() - new Date(cfg.lastPollAt).getTime() >= cfg.pollIntervalMinutes * 60_000;
}

/** The 70mm check is cheap (1–2 requests per favorite theatre), so it runs often. */
export const SEVENTY_MM_INTERVAL_MINUTES = 5;
const MAX_BACKOFF_MS = 60 * 60_000;
const g = globalThis as unknown as { __amc70mmBackoff?: { level: number; until: number } };

/** Runs the 70mm check. After a rate-limited run, waits 10, 20, 40, then 60 minutes. */
export async function check70mmNow(): Promise<SeventyMmSummary> {
  const s = await run70mmExclusive({ db: getDb(), client: getAmcClient() });
  const level = s.rateLimited ? (g.__amc70mmBackoff?.level ?? 0) + 1 : 0;
  const delay = Math.min(MAX_BACKOFF_MS, SEVENTY_MM_INTERVAL_MINUTES * 60_000 * 2 ** level);
  g.__amc70mmBackoff = { level, until: level ? Date.now() + delay : 0 };
  return s;
}

export function check70mmIsDue(now = new Date()): boolean {
  if (now.getTime() < (g.__amc70mmBackoff?.until ?? 0)) return false;
  const cfg = getSettings(getDb());
  if (!cfg.last70mmCheckAt) return true;
  return now.getTime() - new Date(cfg.last70mmCheckAt).getTime() >= SEVENTY_MM_INTERVAL_MINUTES * 60_000;
}
