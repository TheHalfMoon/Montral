import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
} from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { dirname, isAbsolute, resolve } from "node:path";
import { AUTO, REGION_ID } from "../../api/src/regions";
import type { ManagedProbeKekProvider } from "../../api/src/managed-probe-kek-provider";

const STORE_ERROR = "Managed probe credential storage unavailable";
const PURPOSE = "probe-hmac-signing";
const FORMAT_VERSION = 1;
const ALGORITHM = "A256GCM";
const NONCE_BYTES = 12;
const CREDENTIAL_BYTES = 32;
const TAG_BYTES = 16;
const SCHEMA_VERSION = 2;
const MAX_OVERLAP_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 5_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const AAD_PREFIX = "montral:probe-runtime-credential:v1";

export type StageOutcome = "prepared" | "grant_replay" | "grant_conflict" | "credential_exists" | "version_exists" | "decommissioned";
export type ActivateOutcome = "activated" | "command_replay" | "command_conflict" | "missing_or_revoked" | "expired" | "decommissioned" | "invalid_window";
export type RevokeCommandOutcome = "revoked" | "unchanged" | "command_replay" | "command_conflict";
type RevokeOutcome = "revoked" | "unchanged";
type CredentialCallback<T> = (credential: Uint8Array) => T;

type CredentialRow = {
  version_id: string;
  purpose: string;
  state: string;
  format_version: number;
  algorithm: string;
  key_version: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  expires_at_ms: number | null;
  retiring_until_ms: number | null;
};

function unavailable(): Error {
  return new Error(STORE_ERROR);
}

function validRegion(region: string): boolean {
  return typeof region === "string" && region !== AUTO && REGION_ID.test(region);
}

function validVersionId(versionId: string): boolean {
  return typeof versionId === "string" && UUID_V4.test(versionId);
}

function aad(region: string, versionId: string, keyVersion: number): Buffer {
  return Buffer.from(JSON.stringify([AAD_PREFIX, PURPOSE, region, versionId, keyVersion]), "utf8");
}

function assertLinux(): void {
  if (process.platform !== "linux" || typeof process.getuid !== "function") throw unavailable();
}

function assertOwnedDirectory(path: string, uid: number): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) throw unavailable();
}

function assertOwnedDatabase(path: string, uid: number): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600) throw unavailable();
}

function createOrValidateDatabaseFile(path: string, uid: number): void {
  if (!existsSync(path)) {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      // Another process may have won initial creation. Validate its file before opening it.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw unavailable();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  assertOwnedDatabase(path, uid);
}

function createV2SchemaObjects(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      schema_version INTEGER NOT NULL CHECK(schema_version IN (1,2)),
      region TEXT NOT NULL,
      decommissioned_at_ms INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS credential_version (
      region TEXT NOT NULL CHECK(length(region) BETWEEN 2 AND 24 AND region NOT GLOB '*[^a-z0-9-]*' AND substr(region,1,1) GLOB '[a-z0-9]' AND region <> 'auto'),
      version_id TEXT NOT NULL CHECK(length(version_id)=36),
      purpose TEXT NOT NULL CHECK(purpose='probe-hmac-signing'),
      state TEXT NOT NULL CHECK(state IN ('prepared','active','retiring','revoked')),
      format_version INTEGER NOT NULL CHECK(format_version=1),
      algorithm TEXT NOT NULL CHECK(algorithm='A256GCM'),
      key_version INTEGER NOT NULL CHECK(key_version BETWEEN 1 AND 2147483647),
      nonce BLOB NOT NULL CHECK(length(nonce)=12),
      ciphertext BLOB NOT NULL CHECK(length(ciphertext)=48),
      expires_at_ms INTEGER,
      retiring_until_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(region,version_id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS managed_probe_one_prepared_per_region
      ON credential_version(region) WHERE state='prepared';
    CREATE UNIQUE INDEX IF NOT EXISTS managed_probe_one_active_per_region
      ON credential_version(region) WHERE state='active';
    CREATE UNIQUE INDEX IF NOT EXISTS managed_probe_one_retiring_per_region
      ON credential_version(region) WHERE state='retiring';
    CREATE TABLE IF NOT EXISTS enrollment_grant (
      grant_id TEXT PRIMARY KEY CHECK(length(grant_id)=36),
      region TEXT NOT NULL,
      version_id TEXT NOT NULL CHECK(length(version_id)=36),
      binding BLOB NOT NULL CHECK(length(binding)=32),
      created_at_ms INTEGER NOT NULL,
      FOREIGN KEY(region,version_id) REFERENCES credential_version(region,version_id),
      UNIQUE(region,version_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lifecycle_command (
      command_id TEXT PRIMARY KEY CHECK(length(command_id)=36),
      command_type TEXT NOT NULL CHECK(command_type IN ('activate','revoke')),
      binding BLOB NOT NULL CHECK(length(binding)=32),
      applied_at_ms INTEGER NOT NULL
    ) STRICT;
  `);
}

function createSchema(db: DatabaseSync, region: string): void {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
  const check = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined;
  if (check?.integrity_check !== "ok") throw unavailable();

  const existingMetaTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_meta'").get();
  if (!existingMetaTable) {
    db.exec("BEGIN IMMEDIATE");
    try {
      createV2SchemaObjects(db);
      db.prepare("INSERT INTO store_meta(singleton,schema_version,region,decommissioned_at_ms) VALUES(1,?,?,NULL)").run(SCHEMA_VERSION, region);
      db.exec("COMMIT");
    } catch {
      try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    }
    db.exec("PRAGMA foreign_keys=ON;");
    return;
  }

  const preMeta = db.prepare("SELECT schema_version,region FROM store_meta WHERE singleton=1").get() as
    { schema_version?: unknown; region?: unknown } | undefined;
  if (!preMeta || preMeta.region !== region) throw unavailable();
  if (preMeta.schema_version === 1) {
    // PRAGMA foreign_keys cannot be toggled inside a transaction; toggle outside for v1 -> v2 table rebuild.
    db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;");
    try {
      db.exec(`
        CREATE TABLE store_meta_v2 (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          schema_version INTEGER NOT NULL CHECK(schema_version IN (1,2)),
          region TEXT NOT NULL,
          decommissioned_at_ms INTEGER
        ) STRICT;
        INSERT INTO store_meta_v2(singleton,schema_version,region,decommissioned_at_ms)
          SELECT singleton, 2, region, NULL FROM store_meta WHERE singleton=1;
        DROP TABLE store_meta;
        ALTER TABLE store_meta_v2 RENAME TO store_meta;

        ALTER TABLE credential_version RENAME TO credential_version_v1;
        DROP INDEX IF EXISTS managed_probe_one_prepared_per_region;
        CREATE TABLE credential_version (
          region TEXT NOT NULL CHECK(length(region) BETWEEN 2 AND 24 AND region NOT GLOB '*[^a-z0-9-]*' AND substr(region,1,1) GLOB '[a-z0-9]' AND region <> 'auto'),
          version_id TEXT NOT NULL CHECK(length(version_id)=36),
          purpose TEXT NOT NULL CHECK(purpose='probe-hmac-signing'),
          state TEXT NOT NULL CHECK(state IN ('prepared','active','retiring','revoked')),
          format_version INTEGER NOT NULL CHECK(format_version=1),
          algorithm TEXT NOT NULL CHECK(algorithm='A256GCM'),
          key_version INTEGER NOT NULL CHECK(key_version BETWEEN 1 AND 2147483647),
          nonce BLOB NOT NULL CHECK(length(nonce)=12),
          ciphertext BLOB NOT NULL CHECK(length(ciphertext)=48),
          expires_at_ms INTEGER,
          retiring_until_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY(region,version_id)
        ) STRICT;
        INSERT INTO credential_version(
          region,version_id,purpose,state,format_version,algorithm,key_version,nonce,ciphertext,
          expires_at_ms,retiring_until_ms,created_at_ms,updated_at_ms
        )
        SELECT region,version_id,purpose,state,format_version,algorithm,key_version,nonce,ciphertext,
          NULL,NULL,created_at_ms,updated_at_ms
        FROM credential_version_v1;
        DROP TABLE credential_version_v1;
        CREATE UNIQUE INDEX IF NOT EXISTS managed_probe_one_prepared_per_region
          ON credential_version(region) WHERE state='prepared';
        CREATE UNIQUE INDEX IF NOT EXISTS managed_probe_one_active_per_region
          ON credential_version(region) WHERE state='active';
        CREATE UNIQUE INDEX IF NOT EXISTS managed_probe_one_retiring_per_region
          ON credential_version(region) WHERE state='retiring';

        ALTER TABLE enrollment_grant RENAME TO enrollment_grant_v1;
        CREATE TABLE enrollment_grant (
          grant_id TEXT PRIMARY KEY CHECK(length(grant_id)=36),
          region TEXT NOT NULL,
          version_id TEXT NOT NULL CHECK(length(version_id)=36),
          binding BLOB NOT NULL CHECK(length(binding)=32),
          created_at_ms INTEGER NOT NULL,
          FOREIGN KEY(region,version_id) REFERENCES credential_version(region,version_id),
          UNIQUE(region,version_id)
        ) STRICT;
        INSERT INTO enrollment_grant(grant_id,region,version_id,binding,created_at_ms)
          SELECT grant_id,region,version_id,binding,created_at_ms FROM enrollment_grant_v1;
        DROP TABLE enrollment_grant_v1;

        CREATE TABLE IF NOT EXISTS lifecycle_command (
          command_id TEXT PRIMARY KEY CHECK(length(command_id)=36),
          command_type TEXT NOT NULL CHECK(command_type IN ('activate','revoke')),
          binding BLOB NOT NULL CHECK(length(binding)=32),
          applied_at_ms INTEGER NOT NULL
        ) STRICT;
      `);
      db.exec("COMMIT");
    } catch {
      try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    }
  } else if (preMeta.schema_version !== SCHEMA_VERSION) {
    throw unavailable();
  }

  db.exec("PRAGMA foreign_keys=ON;");
  const fkCheck = db.prepare("PRAGMA foreign_key_check").all();
  if (fkCheck.length > 0) throw unavailable();
}

function safeRun<T>(callback: () => T): T {
  try { return callback(); } catch { throw unavailable(); }
}

function statement(db: DatabaseSync, sql: string): StatementSync {
  return db.prepare(sql);
}

export class ManagedProbeCredentialStore {
  private constructor(
    private readonly db: DatabaseSync,
    private readonly region: string,
    private readonly keyProvider: ManagedProbeKekProvider,
  ) {}

  /** Non-secret identity binding used to prevent a receiver from staging one region into another region's store. */
  get regionId(): string {
    return this.region;
  }

  static open(input: {
    databasePath: string;
    region: string;
    keyProvider: ManagedProbeKekProvider;
  }): ManagedProbeCredentialStore {
    try {
      assertLinux();
      if (!input || !validRegion(input.region) || !isAbsolute(input.databasePath) || !input.keyProvider) throw unavailable();
      const databasePath = resolve(input.databasePath);
      const directory = dirname(databasePath);
      const uid = process.getuid!();
      assertOwnedDirectory(directory, uid);
      createOrValidateDatabaseFile(databasePath, uid);
      const db = new DatabaseSync(databasePath);
      try {
        createSchema(db, input.region);
      } catch {
        db.close();
        throw unavailable();
      }
      return new ManagedProbeCredentialStore(db, input.region, input.keyProvider);
    } catch {
      throw unavailable();
    }
  }

  async stagePreparedCredential(input: { versionId: string; grantId: string; grantBinding: Uint8Array; credential: Uint8Array }): Promise<StageOutcome> {
    if (!input || !validVersionId(input.versionId) || !validVersionId(input.grantId) ||
        !(input.grantBinding instanceof Uint8Array) || input.grantBinding.byteLength !== 32 ||
        !(input.credential instanceof Uint8Array) || input.credential.byteLength !== CREDENTIAL_BYTES) {
      throw unavailable();
    }
    // Detach from caller-owned memory before yielding to the asynchronous key provider.
    const credential = Buffer.from(input.credential);
    const grantBinding = Buffer.from(input.grantBinding);

    let active: { version: number; key: Uint8Array } | null;
    try { active = await this.keyProvider.getActiveKey(); } catch {
      credential.fill(0);
      grantBinding.fill(0);
      throw unavailable();
    }
    if (!active || !Number.isSafeInteger(active.version) || active.version < 1 || active.version > 2_147_483_647 ||
        !(active.key instanceof Uint8Array) || active.key.byteLength !== 32) {
      if (active?.key instanceof Uint8Array) this.releaseProviderKey(active.key);
      credential.fill(0);
      grantBinding.fill(0);
      throw unavailable();
    }

    const key = Buffer.from(active.key);
    const nonce = randomBytes(NONCE_BYTES);
    let ciphertext: Buffer | undefined;
    try {
      const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad(this.region, input.versionId, active.version));
      const encrypted = Buffer.concat([cipher.update(credential), cipher.final(), cipher.getAuthTag()]);
      ciphertext = encrypted;
      const now = Date.now();
      this.db.exec("BEGIN IMMEDIATE");
      const meta = statement(this.db, "SELECT decommissioned_at_ms FROM store_meta WHERE singleton=1").get() as
        { decommissioned_at_ms: number | null } | undefined;
      if (meta?.decommissioned_at_ms !== null) {
        this.db.exec("COMMIT");
        return "decommissioned";
      }
      const grant = statement(this.db, "SELECT region,version_id,binding FROM enrollment_grant WHERE grant_id=?").get(input.grantId) as
        { region: string; version_id: string; binding: Uint8Array } | undefined;
      if (grant) {
        const storedBinding = Buffer.from(grant.binding);
        const suppliedBinding = Buffer.from(grantBinding);
        const exact = grant.region === this.region && grant.version_id === input.versionId &&
          storedBinding.byteLength === 32 && timingSafeEqual(storedBinding, suppliedBinding);
        storedBinding.fill(0);
        suppliedBinding.fill(0);
        this.db.exec("COMMIT");
        return exact ? "grant_replay" : "grant_conflict";
      }
      const existingVersion = statement(this.db, "SELECT 1 FROM credential_version WHERE region=? AND version_id=?").get(this.region, input.versionId);
      if (existingVersion) {
        this.db.exec("COMMIT");
        return "version_exists";
      }
      const existingPrepared = statement(this.db, "SELECT 1 FROM credential_version WHERE region=? AND state='prepared'").get(this.region);
      if (existingPrepared) {
        this.db.exec("COMMIT");
        return "credential_exists";
      }
      statement(this.db, `INSERT INTO credential_version
        (region,version_id,purpose,state,format_version,algorithm,key_version,nonce,ciphertext,expires_at_ms,retiring_until_ms,created_at_ms,updated_at_ms)
        VALUES(?,?,?,'prepared',1,'A256GCM',?,?,?,NULL,NULL,?,?)`).run(
          this.region, input.versionId, PURPOSE, active.version, nonce, encrypted, now, now,
        );
      statement(this.db, "INSERT INTO enrollment_grant(grant_id,region,version_id,binding,created_at_ms) VALUES(?,?,?,?,?)")
        .run(input.grantId, this.region, input.versionId, grantBinding, now);
      this.db.exec("COMMIT");
      return "prepared";
    } catch {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    } finally {
      key.fill(0);
      credential.fill(0);
      grantBinding.fill(0);
      nonce.fill(0);
      ciphertext?.fill(0);
      this.releaseProviderKey(active.key);
    }
  }

  private isUsableSigningRow(row: CredentialRow | undefined, nowMs: number): row is CredentialRow {
    if (!row || row.purpose !== PURPOSE || row.format_version !== FORMAT_VERSION || row.algorithm !== ALGORITHM ||
        !Number.isSafeInteger(row.key_version) || row.key_version < 1 || row.key_version > 2_147_483_647 ||
        !(row.nonce instanceof Uint8Array) || row.nonce.byteLength !== NONCE_BYTES ||
        !(row.ciphertext instanceof Uint8Array) || row.ciphertext.byteLength !== CREDENTIAL_BYTES + TAG_BYTES) {
      return false;
    }
    if (row.expires_at_ms !== null && row.expires_at_ms <= nowMs) return false;
    if (row.state === "active") return true;
    if (row.state === "retiring" && row.retiring_until_ms !== null && row.retiring_until_ms > nowMs) return true;
    return false;
  }

  private async runWithRowCallback<T>(
    versionId: string,
    isAllowed: (row: CredentialRow | undefined) => row is CredentialRow,
    callback: CredentialCallback<T>,
  ): Promise<T | null> {
    if (!validVersionId(versionId) || typeof callback !== "function") throw unavailable();
    const preMeta = safeRun(() => statement(this.db, "SELECT decommissioned_at_ms FROM store_meta WHERE singleton=1").get() as
      { decommissioned_at_ms: number | null } | undefined);
    if (!preMeta || preMeta.decommissioned_at_ms !== null) return null;
    const row = safeRun(() => statement(this.db, `SELECT version_id,purpose,state,format_version,algorithm,key_version,nonce,ciphertext,expires_at_ms,retiring_until_ms
      FROM credential_version WHERE region=? AND version_id=?`).get(this.region, versionId) as CredentialRow | undefined);
    if (!isAllowed(row)) return null;

    let supplied: Uint8Array | null;
    try { supplied = await this.keyProvider.getKey(row.key_version); } catch { throw unavailable(); }
    if (!(supplied instanceof Uint8Array) || supplied.byteLength !== 32) {
      if (supplied instanceof Uint8Array) this.releaseProviderKey(supplied);
      throw unavailable();
    }

    const key = Buffer.from(supplied);
    let nonce: Buffer | undefined;
    let stored: Buffer | undefined;
    let credential: Buffer | undefined;
    let transactionOpen = false;
    let callbackThrew = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const meta = statement(this.db, "SELECT decommissioned_at_ms FROM store_meta WHERE singleton=1").get() as
        { decommissioned_at_ms: number | null } | undefined;
      const current = statement(this.db, `SELECT version_id,purpose,state,format_version,algorithm,key_version,nonce,ciphertext,expires_at_ms,retiring_until_ms
        FROM credential_version WHERE region=? AND version_id=?`).get(this.region, versionId) as CredentialRow | undefined;
      if (!meta || meta.decommissioned_at_ms !== null || !isAllowed(current) || current.key_version !== row.key_version) {
        this.db.exec("COMMIT");
        transactionOpen = false;
        return null;
      }
      const nonceCopy = Buffer.from(current.nonce);
      const storedCopy = Buffer.from(current.ciphertext);
      nonce = nonceCopy;
      stored = storedCopy;
      const decipher = createDecipheriv("aes-256-gcm", key, nonceCopy, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(this.region, versionId, row.key_version));
      decipher.setAuthTag(storedCopy.subarray(CREDENTIAL_BYTES));
      const decrypted = Buffer.concat([decipher.update(storedCopy.subarray(0, CREDENTIAL_BYTES)), decipher.final()]);
      credential = decrypted;
      if (decrypted.byteLength !== CREDENTIAL_BYTES) throw unavailable();

      let result: T;
      try {
        result = callback(decrypted);
      } catch (error) {
        callbackThrew = true;
        throw error;
      }
      if (result !== null && (typeof result === "object" || typeof result === "function") &&
          typeof (result as { then?: unknown }).then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw unavailable();
      }
      this.db.exec("COMMIT");
      transactionOpen = false;
      return result;
    } catch (error) {
      if (transactionOpen) {
        try { this.db.exec("ROLLBACK"); } catch { /* connection failure */ }
        transactionOpen = false;
      }
      if (callbackThrew) throw error;
      throw unavailable();
    } finally {
      credential?.fill(0);
      key.fill(0);
      nonce?.fill(0);
      stored?.fill(0);
      this.releaseProviderKey(supplied);
    }
  }

  async withPreparedCredential<T>(versionId: string, callback: CredentialCallback<T>): Promise<T | null> {
    return this.runWithRowCallback(
      versionId,
      (row): row is CredentialRow => Boolean(
        row && row.state === "prepared" && row.purpose === PURPOSE && row.format_version === FORMAT_VERSION &&
        row.algorithm === ALGORITHM && Number.isSafeInteger(row.key_version) && row.key_version >= 1 &&
        row.key_version <= 2_147_483_647 && row.nonce instanceof Uint8Array && row.nonce.byteLength === NONCE_BYTES &&
        row.ciphertext instanceof Uint8Array && row.ciphertext.byteLength === CREDENTIAL_BYTES + TAG_BYTES,
      ),
      callback,
    );
  }

  /** Decrypt and use an active (or unexpired retiring) runtime signing credential synchronously; never accepts prepared/revoked. */
  async withSigningCredential<T>(versionId: string, nowMs: number, callback: CredentialCallback<T>): Promise<T | null> {
    if (!Number.isSafeInteger(nowMs)) throw unavailable();
    return this.runWithRowCallback(
      versionId,
      (row): row is CredentialRow => this.isUsableSigningRow(row, nowMs),
      callback,
    );
  }

  activatePreparedCredential(input: {
    versionId: string;
    commandId: string;
    commandBinding: Uint8Array;
    retirePreviousVersionId: string | null;
    previousExpiresAtMs: number | null;
    credentialExpiresAtMs: number | null;
    nowMs?: number;
  }): ActivateOutcome {
    if (!input || !validVersionId(input.versionId) || !validVersionId(input.commandId) ||
        !(input.commandBinding instanceof Uint8Array) || input.commandBinding.byteLength !== 32 ||
        (input.retirePreviousVersionId !== null && (!validVersionId(input.retirePreviousVersionId) || input.retirePreviousVersionId === input.versionId))) {
      throw unavailable();
    }
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isSafeInteger(nowMs)) throw unavailable();
    if (input.retirePreviousVersionId === null && input.previousExpiresAtMs !== null) return "invalid_window";
    let boundedPreviousExpiresAtMs: number | null = null;
    if (input.previousExpiresAtMs !== null) {
      if (!Number.isSafeInteger(input.previousExpiresAtMs) || input.previousExpiresAtMs - nowMs > MAX_OVERLAP_MS + CLOCK_SKEW_MS) {
        return "invalid_window";
      }
      boundedPreviousExpiresAtMs = Math.min(input.previousExpiresAtMs, nowMs + MAX_OVERLAP_MS);
    }
    if (input.credentialExpiresAtMs !== null && !Number.isSafeInteger(input.credentialExpiresAtMs)) {
      return "invalid_window";
    }

    const commandBinding = Buffer.from(input.commandBinding);
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const existingCmd = statement(this.db, "SELECT command_type,binding FROM lifecycle_command WHERE command_id=?")
        .get(input.commandId) as { command_type: string; binding: Uint8Array } | undefined;
      if (existingCmd) {
        const storedBinding = Buffer.from(existingCmd.binding);
        const exact = existingCmd.command_type === "activate" && storedBinding.byteLength === 32 &&
          timingSafeEqual(storedBinding, commandBinding);
        storedBinding.fill(0);
        this.db.exec("COMMIT");
        return exact ? "command_replay" : "command_conflict";
      }

      const meta = statement(this.db, "SELECT decommissioned_at_ms FROM store_meta WHERE singleton=1").get() as
        { decommissioned_at_ms: number | null } | undefined;
      if (!meta || meta.decommissioned_at_ms !== null) {
        this.db.exec("COMMIT");
        return "decommissioned";
      }

      const target = statement(this.db, "SELECT state,expires_at_ms FROM credential_version WHERE region=? AND version_id=?")
        .get(this.region, input.versionId) as { state: string; expires_at_ms: number | null } | undefined;
      if (!target || target.state !== "prepared") {
        this.db.exec("COMMIT");
        return "missing_or_revoked";
      }
      const nextExpiresAt = input.credentialExpiresAtMs ?? target.expires_at_ms;
      if (nextExpiresAt !== null && nextExpiresAt <= nowMs) {
        this.db.exec("COMMIT");
        return "expired";
      }

      statement(this.db, `UPDATE credential_version SET state='revoked',updated_at_ms=? WHERE region=? AND state='retiring'`)
        .run(nowMs, this.region);
      const currentActive = statement(this.db, "SELECT version_id FROM credential_version WHERE region=? AND state='active'")
        .get(this.region) as { version_id: string } | undefined;
      if (currentActive) {
        if (input.retirePreviousVersionId === currentActive.version_id &&
            boundedPreviousExpiresAtMs !== null && boundedPreviousExpiresAtMs > nowMs) {
          statement(this.db, `UPDATE credential_version SET state='retiring',retiring_until_ms=?,updated_at_ms=?
            WHERE region=? AND version_id=?`).run(boundedPreviousExpiresAtMs, nowMs, this.region, currentActive.version_id);
        } else {
          statement(this.db, `UPDATE credential_version SET state='revoked',updated_at_ms=? WHERE region=? AND version_id=?`)
            .run(nowMs, this.region, currentActive.version_id);
        }
      }

      statement(this.db, `UPDATE credential_version SET state='active',expires_at_ms=?,retiring_until_ms=NULL,updated_at_ms=?
        WHERE region=? AND version_id=? AND state='prepared'`).run(nextExpiresAt, nowMs, this.region, input.versionId);
      statement(this.db, "INSERT INTO lifecycle_command(command_id,command_type,binding,applied_at_ms) VALUES(?,?,?,?)")
        .run(input.commandId, "activate", commandBinding, nowMs);
      this.db.exec("COMMIT");
      return "activated";
    } catch {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    } finally {
      commandBinding.fill(0);
    }
  }

  revokeCredential(input: {
    versionId: string;
    commandId: string;
    commandBinding: Uint8Array;
    decommission: boolean;
    nowMs?: number;
  }): RevokeCommandOutcome {
    if (!input || !validVersionId(input.commandId) || typeof input.decommission !== "boolean" ||
        !(input.commandBinding instanceof Uint8Array) || input.commandBinding.byteLength !== 32 ||
        (input.versionId !== "*" && (input.decommission || !validVersionId(input.versionId)))) {
      throw unavailable();
    }
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isSafeInteger(nowMs)) throw unavailable();

    const commandBinding = Buffer.from(input.commandBinding);
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const existingCmd = statement(this.db, "SELECT command_type,binding FROM lifecycle_command WHERE command_id=?")
        .get(input.commandId) as { command_type: string; binding: Uint8Array } | undefined;
      if (existingCmd) {
        const storedBinding = Buffer.from(existingCmd.binding);
        const exact = existingCmd.command_type === "revoke" && storedBinding.byteLength === 32 &&
          timingSafeEqual(storedBinding, commandBinding);
        storedBinding.fill(0);
        this.db.exec("COMMIT");
        return exact ? "command_replay" : "command_conflict";
      }

      const result = input.versionId === "*"
        ? statement(this.db, `UPDATE credential_version SET state='revoked',updated_at_ms=?
            WHERE region=? AND state IN ('prepared','active','retiring')`).run(nowMs, this.region)
        : statement(this.db, `UPDATE credential_version SET state='revoked',updated_at_ms=?
            WHERE region=? AND version_id=? AND state IN ('prepared','active','retiring')`).run(nowMs, this.region, input.versionId);

      if (input.decommission) {
        statement(this.db, "UPDATE store_meta SET decommissioned_at_ms=COALESCE(decommissioned_at_ms,?) WHERE singleton=1")
          .run(nowMs);
      }

      statement(this.db, "INSERT INTO lifecycle_command(command_id,command_type,binding,applied_at_ms) VALUES(?,?,?,?)")
        .run(input.commandId, "revoke", commandBinding, nowMs);
      this.db.exec("COMMIT");
      return Number(result.changes) > 0 || input.decommission ? "revoked" : "unchanged";
    } catch {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    } finally {
      commandBinding.fill(0);
    }
  }

  pruneExpiredCredentials(nowMs = Date.now()): number {
    if (!Number.isSafeInteger(nowMs)) throw unavailable();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const result = statement(this.db, `UPDATE credential_version SET state='revoked',updated_at_ms=?
        WHERE region=? AND (
          (state='retiring' AND retiring_until_ms <= ?)
          OR (state IN ('active','retiring') AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?)
        )`).run(nowMs, this.region, nowMs, nowMs);
      this.db.exec("COMMIT");
      return Number(result.changes);
    } catch {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    }
  }

  revokePreparedCredential(versionId: string): RevokeOutcome {
    if (!validVersionId(versionId)) throw unavailable();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const result = statement(this.db, `UPDATE credential_version SET state='revoked',updated_at_ms=?
        WHERE region=? AND version_id=? AND state='prepared'`).run(Date.now(), this.region, versionId);
      this.db.exec("COMMIT");
      return Number(result.changes) === 1 ? "revoked" : "unchanged";
    } catch {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw unavailable();
    }
  }

  close(): void {
    try { this.db.close(); } catch { throw unavailable(); }
  }

  private releaseProviderKey(key: Uint8Array): void {
    try { this.keyProvider.releaseKey?.(key); } catch { /* cleanup must not replace operation result */ }
  }
}

export function openManagedProbeCredentialStore(input: {
  databasePath: string;
  region: string;
  keyProvider: ManagedProbeKekProvider;
}): ManagedProbeCredentialStore {
  return ManagedProbeCredentialStore.open(input);
}
