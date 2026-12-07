import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Db } from "./client";

/**
 * Wraps Better Auth's Drizzle adapter so queries and nested transactions automatically join any active
 * `AsyncLocalStorage` PostgreSQL transaction opened via `database.transaction(...)`. Outside a transaction,
 * it delegates directly to the root Drizzle handle. Inside a `{ max: 1 }` Worker/Node transaction, nested
 * `adapter.transaction(...)` calls reuse the active connection via PostgreSQL savepoints instead of deadlocking.
 */
export function createTransactionalAuthAdapter(
  rootDb: Db,
  schema: Record<string, unknown>,
  getActiveDb: () => Db | undefined,
  runTransaction: <T>(work: () => Promise<T>) => Promise<T>,
) {
  const baseFactory = drizzleAdapter(rootDb, { provider: "pg", schema });
  return (options: Parameters<typeof baseFactory>[0]) => {
    const baseAdapter = baseFactory(options);
    const txAdapters = new WeakMap<object, ReturnType<typeof baseFactory>>();
    const activeAdapter = () => {
      const txDb = getActiveDb();
      if (!txDb) return baseAdapter;
      let cached = txAdapters.get(txDb);
      if (!cached) {
        cached = drizzleAdapter(txDb, { provider: "pg", schema })(options);
        txAdapters.set(txDb, cached);
      }
      return cached;
    };
    return new Proxy(baseAdapter, {
      get(_target, prop) {
        if (prop === "transaction") {
          return async <R>(cb: (trx: typeof baseAdapter) => Promise<R>) =>
            runTransaction(() => cb(activeAdapter()));
        }
        const adapter = activeAdapter();
        const value = Reflect.get(adapter, prop, adapter);
        return typeof value === "function" ? value.bind(adapter) : value;
      },
    });
  };
}
