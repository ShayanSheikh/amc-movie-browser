import { and, eq, gte, isNull } from "drizzle-orm";
import type { Db } from "../../db";
import { alerts, type AlertKind, type AlertPayload } from "../../db/schema";

export type SendFn = (url: string, kind: AlertKind, payload: AlertPayload) => Promise<void>;

/** Retry failed webhook deliveries for this long, then give up (they stay in the in-app feed). */
const DELIVERY_RETRY_MS = 24 * 60 * 60_000;

/** Sends every undelivered alert still inside the retry window, oldest first. */
export async function deliverPending(
  db: Db,
  webhookUrl: string | null,
  now: Date,
  send: SendFn,
): Promise<{ delivered: number; errors: string[] }> {
  const out = { delivered: 0, errors: [] as string[] };
  if (!webhookUrl) return out;
  const cutoff = new Date(now.getTime() - DELIVERY_RETRY_MS).toISOString();
  const queue = db
    .select()
    .from(alerts)
    .where(and(isNull(alerts.deliveredAt), gte(alerts.createdAt, cutoff)))
    .orderBy(alerts.id)
    .all();
  for (const a of queue) {
    try {
      await send(webhookUrl, a.kind, a.payload);
      db.update(alerts).set({ deliveredAt: new Date().toISOString(), deliveryError: null }).where(eq(alerts.id, a.id)).run();
      out.delivered++;
    } catch (err) {
      db.update(alerts).set({ deliveryError: (err as Error).message }).where(eq(alerts.id, a.id)).run();
      out.errors.push(`webhook: ${(err as Error).message}`);
    }
  }
  return out;
}
