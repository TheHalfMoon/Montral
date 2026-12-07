import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openManagedProbeCredentialStore,
  type ManagedProbeCredentialStore,
} from "./managed-credential-store";
import type { ManagedProbeKekProvider } from "../../api/src/managed-probe-kek-provider";

const REGION = "us-east";
const VERSION = "123e4567-e89b-42d3-a456-426614174000";
const SYNTHETIC_CREDENTIAL = Buffer.from("synthetic-probe-credential-00001");
const SYNTHETIC_KEK = Buffer.alloc(32, 0x31);
const GRANT = "123e4567-e89b-42d3-a456-426614174001";
const BINDING = Buffer.alloc(32, 0x61);

function provider(key = SYNTHETIC_KEK): ManagedProbeKekProvider {
  return {
    async getActiveKey() { return { version: 7, key: Buffer.from(key) }; },
    async getKey(version) { return version === 7 ? Buffer.from(key) : null; },
    releaseKey(value) { value.fill(0); },
  };
}

describe.runIf(process.platform === "linux")("managed probe credential store", () => {
  let root: string;
  let databasePath: string;
  let store: ManagedProbeCredentialStore | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "montral-probe-store-"));
    chmodSync(root, 0o700);
    databasePath = join(root, "credentials.sqlite");
  });

  afterEach(() => {
    try { store?.close(); } catch { /* test cleanup */ }
    store = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("persists only authenticated ciphertext and reopens the exact prepared version", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).toBe("prepared");
    store.close();
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).toBe("grant_replay");
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: Buffer.alloc(32, 0x62), credential: SYNTHETIC_CREDENTIAL })).toBe("grant_conflict");

    let observed: Buffer | undefined;
    const result = await store.withPreparedCredential(VERSION, credential => {
      observed = Buffer.from(credential);
      return "used synchronously";
    });
    expect(result).toBe("used synchronously");
    expect(observed).toEqual(SYNTHETIC_CREDENTIAL);

    const databaseBytes = readFileSync(databasePath);
    expect(databaseBytes.includes(SYNTHETIC_CREDENTIAL)).toBe(false);
    expect(databaseBytes.includes(SYNTHETIC_KEK)).toBe(false);
    expect(databaseBytes.includes(Buffer.from(REGION))).toBe(true);
  });

  it("binds ciphertext to region, version, and KEK version and zeroes callback bytes", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL });
    let borrowed!: Uint8Array;
    await store.withPreparedCredential(VERSION, value => { borrowed = value; });
    expect(Buffer.from(borrowed).every(byte => byte === 0)).toBe(true);

    store.close();
    expect(() => openManagedProbeCredentialStore({ databasePath, region: "eu-west", keyProvider: provider() })).toThrow(
      "Managed probe credential storage unavailable",
    );
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider(Buffer.alloc(32, 0x44)) });
    await expect(store.withPreparedCredential(VERSION, () => undefined)).rejects.toThrow(
      "Managed probe credential storage unavailable",
    );
  });

  it("makes staging idempotent, enforces one prepared credential, and revokes durably", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).toBe("prepared");
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).toBe("grant_replay");
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: Buffer.alloc(32, 0x62), credential: SYNTHETIC_CREDENTIAL })).toBe("grant_conflict");
    expect(await store.stagePreparedCredential({ versionId: VERSION, grantId: randomUUID(), grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).toBe("version_exists");
    expect(await store.stagePreparedCredential({ versionId: randomUUID(), grantId: randomUUID(), grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).toBe("credential_exists");
    expect(store.revokePreparedCredential(VERSION)).toBe("revoked");
    expect(store.revokePreparedCredential(VERSION)).toBe("unchanged");
    expect(await store.withPreparedCredential(VERSION, () => "must not run")).toBeNull();
    store.close();
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    expect(await store.withPreparedCredential(VERSION, () => "must not run after reopen")).toBeNull();
  });

  it("serializes concurrent staging through SQLite's immediate transaction", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    const other = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    try {
      const [left, right] = await Promise.all([
        store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL }),
        other.stagePreparedCredential({ versionId: randomUUID(), grantId: randomUUID(), grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL }),
      ]);
      expect([left, right].filter(result => result === "prepared")).toHaveLength(1);
    expect([left, right].filter(result => result === "credential_exists" || result === "grant_conflict")).toHaveLength(1);
    } finally {
      other.close();
    }
  });

  it("does not release a credential after revocation wins during asynchronous key lookup", async () => {
    let releaseLookup!: (key: Uint8Array | null) => void;
    let lookupStarted!: () => void;
    const started = new Promise<void>(resolve => { lookupStarted = resolve; });
    const gatedProvider: ManagedProbeKekProvider = {
      async getActiveKey() { return { version: 7, key: Buffer.from(SYNTHETIC_KEK) }; },
      getKey() {
        lookupStarted();
        return new Promise(resolve => { releaseLookup = resolve; });
      },
      releaseKey(value) { value.fill(0); },
    };
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: gatedProvider });
    await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL });

    let callbackCalled = false;
    const pendingRead = store.withPreparedCredential(VERSION, () => { callbackCalled = true; });
    await started;
    expect(store.revokePreparedCredential(VERSION)).toBe("revoked");
    releaseLookup(Buffer.from(SYNTHETIC_KEK));
    expect(await pendingRead).toBeNull();
    expect(callbackCalled).toBe(false);
  });

  it("recovers a database after a process dies with an uncommitted transaction", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    store.close();
    store = undefined;
    const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE crash_probe(value TEXT); INSERT INTO crash_probe VALUES('uncommitted');");
      process.kill(process.pid, "SIGKILL");
    `, databasePath], { encoding: "utf8", timeout: 10_000 });
    expect(crash.signal).toBe("SIGKILL");

    const recovered = new DatabaseSync(databasePath);
    try {
      expect(recovered.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(recovered.prepare("SELECT name FROM sqlite_master WHERE name='crash_probe'").get()).toBeUndefined();
    } finally {
      recovered.close();
    }
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
  });

  it("clears decrypted material even when the callback throws and rejects async callbacks", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    await store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL });
    let borrowed!: Uint8Array;
    await expect(store.withPreparedCredential(VERSION, value => {
      borrowed = value;
      throw new Error("synthetic callback failure");
    })).rejects.toThrow("synthetic callback failure");
    expect(Buffer.from(borrowed).every(byte => byte === 0)).toBe(true);
    await expect(store.withPreparedCredential(VERSION, async () => undefined)).rejects.toThrow(
      "Managed probe credential storage unavailable",
    );
  });

  it("fails closed on invalid identities and insecure database paths", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    await expect(store.stagePreparedCredential({ versionId: "not-a-uuid", grantId: GRANT, grantBinding: BINDING, credential: SYNTHETIC_CREDENTIAL })).rejects.toThrow(
      "Managed probe credential storage unavailable",
    );
    await expect(store.stagePreparedCredential({ versionId: VERSION, grantId: GRANT, grantBinding: BINDING, credential: Buffer.alloc(31) })).rejects.toThrow(
      "Managed probe credential storage unavailable",
    );
    store.close();
    store = undefined;
    chmodSync(databasePath, 0o644);
    expect(() => openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() })).toThrow(
      "Managed probe credential storage unavailable",
    );
  });

  it("activates, enforces <=15m rotation overlap, prunes expired credentials, and locks down on decommission", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    const v1 = randomUUID();
    const v2 = randomUUID();
    const g1 = randomUUID();
    const g2 = randomUUID();
    const b1 = createHash("sha256").update("g1").digest();
    const b2 = createHash("sha256").update("g2").digest();
    const c1 = createHash("sha256").update("c1").digest();
    const c2 = createHash("sha256").update("c2").digest();
    const now = Date.now();

    expect(await store.stagePreparedCredential({ versionId: v1, grantId: g1, grantBinding: b1, credential: c1 })).toBe("prepared");
    // Prepared credential cannot sign runtime checks yet.
    expect(await store.withSigningCredential(v1, now, () => "nope")).toBeNull();

    // Overlap > 15 minutes + 5s clock skew tolerance fails closed.
    const actCmd1 = randomUUID();
    const actBind1 = createHash("sha256").update("a1").digest();
    expect(store.activatePreparedCredential({
      versionId: v1, commandId: actCmd1, commandBinding: actBind1,
      retirePreviousVersionId: v2, previousExpiresAtMs: now + 15 * 60 * 1000 + 5_001, credentialExpiresAtMs: null, nowMs: now,
    })).toBe("invalid_window");

    expect(store.activatePreparedCredential({
      versionId: v1, commandId: actCmd1, commandBinding: actBind1,
      retirePreviousVersionId: null, previousExpiresAtMs: null, credentialExpiresAtMs: now + 3_600_000, nowMs: now,
    })).toBe("activated");
    expect(store.activatePreparedCredential({
      versionId: v1, commandId: actCmd1, commandBinding: actBind1,
      retirePreviousVersionId: null, previousExpiresAtMs: null, credentialExpiresAtMs: now + 3_600_000, nowMs: now,
    })).toBe("command_replay");
    expect(await store.withSigningCredential(v1, now + 100, (bytes) => Buffer.from(bytes))).toEqual(c1);

    // Stage and activate v2 with 60s retiring overlap for v1.
    expect(await store.stagePreparedCredential({ versionId: v2, grantId: g2, grantBinding: b2, credential: c2 })).toBe("prepared");
    const actCmd2 = randomUUID();
    const actBind2 = createHash("sha256").update("a2").digest();
    expect(store.activatePreparedCredential({
      versionId: v2, commandId: actCmd2, commandBinding: actBind2,
      retirePreviousVersionId: v1, previousExpiresAtMs: now + 60_000, credentialExpiresAtMs: null, nowMs: now + 1_000,
    })).toBe("activated");

    expect(await store.withSigningCredential(v1, now + 30_000, () => "v1-ok")).toBe("v1-ok");
    expect(await store.withSigningCredential(v2, now + 30_000, () => "v2-ok")).toBe("v2-ok");
    expect(await store.withSigningCredential(v1, now + 60_000, () => "v1-expired")).toBeNull();
    expect(store.pruneExpiredCredentials(now + 60_000)).toBe(1);

    // Reopen survives restart with active v2 intact and v1 revoked.
    store.close();
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    expect(await store.withSigningCredential(v1, now + 60_000, () => "still-revoked")).toBeNull();
    expect(await store.withSigningCredential(v2, now + 60_000, () => "still-active")).toBe("still-active");

    // Decommission revokes all remaining credentials and blocks subsequent staging.
    const revCmd = randomUUID();
    const revBind = createHash("sha256").update("r1").digest();
    expect(store.revokeCredential({
      versionId: "*", commandId: revCmd, commandBinding: revBind, decommission: true, nowMs: now + 61_000,
    })).toBe("revoked");
    expect(store.revokeCredential({
      versionId: "*", commandId: revCmd, commandBinding: createHash("sha256").update("other").digest(), decommission: true, nowMs: now + 61_000,
    })).toBe("command_conflict");
    expect(await store.withSigningCredential(v2, now + 61_000, () => "decommissioned")).toBeNull();
    expect(await store.stagePreparedCredential({
      versionId: randomUUID(), grantId: randomUUID(), grantBinding: b1, credential: c1,
    })).toBe("decommissioned");
  });

  it("upgrades populated and empty v1 SQLite stores to v2 without corrupting enrollment_grant foreign keys", async () => {
    for (const populated of [true, false]) {
      const upgradePath = join(root, populated ? "v1-populated.sqlite" : "v1-empty.sqlite");
      const v1Db = new DatabaseSync(upgradePath);
      const now = Date.now();
      const v1Version = randomUUID();
      const v1Grant = randomUUID();
      const v1Bind = createHash("sha256").update("v1g").digest();
      try {
        v1Db.exec(`
          PRAGMA foreign_keys=ON;
          CREATE TABLE store_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL CHECK(schema_version=1), region TEXT NOT NULL) STRICT;
          CREATE TABLE credential_version (
            region TEXT NOT NULL, version_id TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose='probe-hmac-signing'),
            state TEXT NOT NULL CHECK(state IN ('prepared','revoked')), format_version INTEGER NOT NULL CHECK(format_version=1),
            algorithm TEXT NOT NULL CHECK(algorithm='A256GCM'), key_version INTEGER NOT NULL,
            nonce BLOB NOT NULL CHECK(length(nonce)=12), ciphertext BLOB NOT NULL CHECK(length(ciphertext)=48),
            created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY(region,version_id)
          ) STRICT;
          CREATE UNIQUE INDEX managed_probe_one_prepared_per_region ON credential_version(region) WHERE state='prepared';
          CREATE TABLE enrollment_grant (
            grant_id TEXT PRIMARY KEY CHECK(length(grant_id)=36), region TEXT NOT NULL, version_id TEXT NOT NULL,
            binding BLOB NOT NULL CHECK(length(binding)=32), created_at_ms INTEGER NOT NULL,
            FOREIGN KEY(region,version_id) REFERENCES credential_version(region,version_id), UNIQUE(region,version_id)
          ) STRICT;
        `);
        v1Db.prepare("INSERT INTO store_meta(singleton,schema_version,region) VALUES(1,1,?)").run(REGION);
        if (populated) {
          v1Db.prepare(`INSERT INTO credential_version VALUES(?,?,'probe-hmac-signing','prepared',1,'A256GCM',7,?,?,?,?)`)
            .run(REGION, v1Version, Buffer.alloc(12, 5), Buffer.alloc(48, 9), now, now);
          v1Db.prepare("INSERT INTO enrollment_grant VALUES(?,?,?,?,?)")
            .run(v1Grant, REGION, v1Version, v1Bind, now);
        }
      } finally {
        v1Db.close();
      }
      chmodSync(upgradePath, 0o600);

      const upgraded = openManagedProbeCredentialStore({ databasePath: upgradePath, region: REGION, keyProvider: provider() });
      try {
        const schemaCheck = new DatabaseSync(upgradePath);
        try {
          const fkRows = schemaCheck.prepare("PRAGMA foreign_key_list('enrollment_grant')").all() as Array<{ table: string; from: string; to: string }>;
          expect(fkRows.map((r) => `${r.from}->${r.table}.${r.to}`)).toEqual([
            "region->credential_version.region",
            "version_id->credential_version.version_id",
          ]);
        } finally {
          schemaCheck.close();
        }
        const stageNext = await upgraded.stagePreparedCredential({
          versionId: populated ? v1Version : randomUUID(),
          grantId: populated ? v1Grant : randomUUID(),
          grantBinding: v1Bind,
          credential: SYNTHETIC_CREDENTIAL,
        });
        expect(stageNext).toBe(populated ? "grant_replay" : "prepared");
      } finally {
        upgraded.close();
      }
    }
  });

  it("permits 15-minute overlap even with bounded API-ahead clock skew and clamps retiring_until_ms", async () => {
    store = openManagedProbeCredentialStore({ databasePath, region: REGION, keyProvider: provider() });
    const v1 = randomUUID();
    const v2 = randomUUID();
    const c1 = createHash("sha256").update("skew1").digest();
    const c2 = createHash("sha256").update("skew2").digest();
    const b1 = createHash("sha256").update("gb1").digest();
    const b2 = createHash("sha256").update("gb2").digest();
    const now = Date.now();
    await store.stagePreparedCredential({ versionId: v1, grantId: randomUUID(), grantBinding: b1, credential: c1 });
    expect(store.activatePreparedCredential({
      versionId: v1, commandId: randomUUID(), commandBinding: b1,
      retirePreviousVersionId: null, previousExpiresAtMs: null, credentialExpiresAtMs: null, nowMs: now,
    })).toBe("activated");

    await store.stagePreparedCredential({ versionId: v2, grantId: randomUUID(), grantBinding: b2, credential: c2 });
    expect(store.activatePreparedCredential({
      versionId: v2, commandId: randomUUID(), commandBinding: b2,
      retirePreviousVersionId: v1, previousExpiresAtMs: now + 15 * 60 * 1000 + 2_000, credentialExpiresAtMs: null, nowMs: now,
    })).toBe("activated");
    expect(await store.withSigningCredential(v1, now + 15 * 60 * 1000 - 1, () => "ok")).toBe("ok");
    expect(await store.withSigningCredential(v1, now + 15 * 60 * 1000, () => "clamped")).toBeNull();
  });
});
