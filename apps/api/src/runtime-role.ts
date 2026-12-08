export type MontralRole = "all" | "api" | "worker";

export function parseMontralRole(raw: string | undefined): MontralRole {
  const value = raw?.trim().toLowerCase();
  if (!value) return "all";
  if (value === "all" || value === "api" || value === "worker") return value;
  throw new Error(`MONTRAL_ROLE must be "all", "api", or "worker" (got "${raw}")`);
}

function parseBoundedInt(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return n;
}

export function parseCheckQueueConfig(env: {
  CHECK_QUEUE_CONCURRENCY?: string;
  CHECK_QUEUE_CAPACITY?: string;
}): { concurrency: number; maxPending: number } {
  const maxPending = parseBoundedInt("CHECK_QUEUE_CAPACITY", env.CHECK_QUEUE_CAPACITY, 512, 64, 2048);
  const concurrency = parseBoundedInt("CHECK_QUEUE_CONCURRENCY", env.CHECK_QUEUE_CONCURRENCY, 4, 1, 16);
  if (concurrency > maxPending) {
    throw new Error("CHECK_QUEUE_CONCURRENCY cannot exceed CHECK_QUEUE_CAPACITY");
  }
  return { concurrency, maxPending };
}
