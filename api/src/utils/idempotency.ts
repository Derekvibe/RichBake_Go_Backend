import type { ClientSession } from "mongoose";
import { IdempotencyKey } from "../models";
import { ApiError, runTx } from "./transactions";

type Outcome<T> = { replayed: boolean; result: T };

async function findReplay(key: string, userId: string, route: string) {
  const record = await IdempotencyKey.findOne({ key }).lean();
  if (!record) return null;
  if (record.userId.toString() !== userId || record.route !== route) {
    throw new ApiError(409, "DUPLICATE_CLIENT_ID", "This change clashes with another one and could not be saved. Please enter it again.");
  }
  return { replayed: true, result: record.response };
}

/**
 * Runs `fn` in a transaction and, when the request carries a `clientId`, records the result in the
 * same transaction. A repeat of the same `clientId` returns the stored result instead of running again.
 */
export async function runIdempotentTx<T>(clientId: string | undefined, userId: string, route: string, fn: (session: ClientSession) => Promise<T>): Promise<Outcome<T>> {
  if (!clientId) return { replayed: false, result: await runTx(fn) };
  const earlier = await findReplay(clientId, userId, route);
  if (earlier) return earlier as Outcome<T>;
  try {
    const result = await runTx(async (session) => {
      const value = await fn(session);
      await IdempotencyKey.create([{ key: clientId, userId, route, response: value }], { session });
      return value;
    });
    return { replayed: false, result };
  } catch (error) {
    // Two copies of the same request raced; return the one that committed.
    if ((error as { code?: number }).code === 11000) {
      const winner = await findReplay(clientId, userId, route);
      if (winner) return winner as Outcome<T>;
    }
    throw error;
  }
}
