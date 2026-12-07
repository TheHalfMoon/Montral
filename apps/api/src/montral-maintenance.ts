import type { Database } from "@montral/repo";
import { pruneExpiredHookEvents } from "./montral-hooks";
import { pruneExpiredBillingIntents } from "./montral-billing";

/**
 * Complete independent maintenance tasks, even when one fails. An exception
 * from the monitor scheduler must NOT suppress webhook retention, expiry
 * of sandbox checkout nonces, or pending remote probe revocation delivery.
 */
export async function runMontralMaintenance(
  db: Database,
  revocationSync?: () => Promise<{ synced: number; remaining: number }>,
): Promise<{ expiredHooks: number; expiredIntents: number; syncedRevocations?: number }> {
  const tasks: Promise<unknown>[] = [
    pruneExpiredHookEvents(db),
    pruneExpiredBillingIntents(db),
  ];
  if (revocationSync) tasks.push(revocationSync().then((summary) => summary.synced));
  const result = await Promise.allSettled(tasks);
  const errors = result.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
  if (errors.length) throw new AggregateError(errors.map(entry => entry.reason), "Montral retention maintenance failed");
  return {
    expiredHooks: (result[0] as PromiseFulfilledResult<number>).value,
    expiredIntents: (result[1] as PromiseFulfilledResult<number>).value,
    ...(revocationSync ? { syncedRevocations: (result[2] as PromiseFulfilledResult<number>).value } : {}),
  };
}
