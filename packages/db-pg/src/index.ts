import { AsyncLocalStorage } from "node:async_hooks";
import type { Database, OpenDatabase, Repo } from "@montral/repo";
import { createTransactionalAuthAdapter } from "./auth-adapter";
import { createDb, type Db } from "./client";
import { migrate } from "./migrate";
import { createRepo } from "./repo";
import * as schema from "./schema";

export * from "drizzle-orm";
export { createDb, type Db } from "./client";
export { classifyQueueInsertError, createRepo } from "./repo";
export { migrate } from "./migrate";
export * as schema from "./schema";

type SqlTx = {
  unsafe(text: string, params?: unknown[]): Promise<unknown[]>;
};

type TxStore = {
  db: Db;
  query: Database["query"];
  rawTx: Db;
};

/** The Postgres backend: opens one connection pool and exposes it as a `Database`. */
export const openDatabase: OpenDatabase = (connectionString, opts) => {
  const db = createDb(connectionString, opts);
  const txStorage = new AsyncLocalStorage<TxStore>();

  const buildScoped = (rawTx: Db): TxStore => {
    const sqlTx = (rawTx as unknown as { session: { client: SqlTx } }).session.client;
    const txDb = new Proxy(rawTx, {
      get(target, prop) {
        if (prop === "transaction") {
          return async <T>(cb: (tx: Db) => Promise<T>) =>
            inTransaction((store) => cb(store.db));
        }
        if (prop === "$client") return db.$client;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Db;
    const txQuery: Database["query"] = async <R>(text: string, params: unknown[] = []) =>
      (await sqlTx.unsafe(text, params as never[])) as unknown as R[];
    return { db: txDb, query: txQuery, rawTx };
  };

  const inTransaction = async <T>(work: (store: TxStore) => Promise<T>): Promise<T> => {
    const active = txStorage.getStore();
    if (active) {
      return active.rawTx.transaction(async (sp) => {
        const next = buildScoped(sp as unknown as Db);
        return txStorage.run(next, () => work(next));
      });
    }
    return db.transaction(async (tx) => {
      const next = buildScoped(tx as unknown as Db);
      return txStorage.run(next, () => work(next));
    });
  };

  const activeDbProxy = new Proxy(db, {
    get(target, prop) {
      const store = txStorage.getStore();
      if (store) {
        if (prop === "transaction") {
          return async <T>(cb: (tx: Db) => Promise<T>) =>
            inTransaction((inner) => cb(inner.db));
        }
        const value = Reflect.get(store.db, prop, store.db);
        return typeof value === "function" ? value.bind(store.db) : value;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Db;
  const baseRepo = createRepo(activeDbProxy);
  const sharedRepo: Repo = {
    ...baseRepo,
    withUnsuspendedWorkspace: async <T>(orgId: string, work: () => Promise<T>) =>
      inTransaction(async (store) => {
        const org = await store.query<{ id: string }>(`SELECT id FROM organization WHERE id = $1::text FOR KEY SHARE`, [orgId]);
        if (!org.length) return { suspended: true as const };
        const suspended = await store.query<{ one: number }>(`SELECT 1 AS one FROM workspace_suspension WHERE organization_id = $1::text LIMIT 1`, [orgId]);
        if (suspended.length) return { suspended: true as const };
        return { suspended: false as const, value: await work() };
      }),
  };

  const runEdition = async <T>(apply: (scoped: Database) => Promise<T>): Promise<T> =>
    (await db.$client.begin(async (tx) => {
      // Separate from the core Drizzle lock. Each replica migrates the core
      // first, then serializes the entire Montral edition schema as one unit.
      // Transaction-bound queries work with pool max:1 in Workers.
      await tx`select pg_advisory_xact_lock(hashtext('montral:edition:migrate'))`;
      const scoped: Database = {
        ...database,
        query: async <R>(text: string, params: unknown[] = []) =>
          (await tx.unsafe(text, params as never[])) as unknown as R[],
      };
      return apply(scoped);
    })) as T;
  const database: Database = {
    repo: sharedRepo,
    authDatabase: createTransactionalAuthAdapter(db, schema, () => txStorage.getStore()?.db, (work) => inTransaction(() => work())),
    migrate: () => migrate(db),
    migrateEdition: async <T>(apply: (scoped: Database) => Promise<T>): Promise<T> => {
      // A genuine schema upgrade takes table locks, and live traffic may lock the same tables in another order (the
      // billing webhook and checkout functions disagree, so no single order fits both). PostgreSQL then aborts one side
      // with 40P01; the transaction committed nothing, so retry a few times instead of failing the server's start.
      for (let attempt = 1; ; attempt++) {
        try {
          return await runEdition(apply);
        } catch (e) {
          const code = (e as { code?: string }).code;
          if ((code !== "40P01" && code !== "40001") || attempt >= 3) throw e;
          await new Promise((r) => setTimeout(r, 200 * attempt));
        }
      }
    },
    query: async <T>(text: string, params: unknown[] = []) => {
      const active = txStorage.getStore();
      if (active) return active.query<T>(text, params);
      return (await db.$client.unsafe(text, params as never[])) as unknown as T[];
    },
    transaction: async function <T>(this: Database, work: (scoped: Database) => Promise<T>): Promise<T> {
      const base = this ?? database;
      return inTransaction((store) =>
        work({
          ...base,
          query: store.query,
        }),
      );
    },
    close: (timeoutSec = 1) => db.$client.end({ timeout: timeoutSec }),
  };
  return database;
};
