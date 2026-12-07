import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS,
  MAX_MANAGED_PROBE_OVERLAP_MS,
  createManagedProbeActivationProof,
  managedProbeActivationCommandBinding,
  managedProbeRevocationCommandBinding,
  signManagedProbeActivationCommand,
  signManagedProbeRevocationCommand,
  verifyManagedProbeActivationCommand,
  verifyManagedProbeActivationProof,
  verifyManagedProbeRevocationCommand,
} from "./managed-probe-lifecycle-protocol";
import { NonceReplayCache, signProbeV2, verifyProbeV2 } from "./probe-protocol";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");
const apiPublicKeys = new Map([["key-1", publicKey]]);
const region = "us-east";
const endpointUrl = `https://probe.example.test/api/probe/${region}`;

describe("managed probe lifecycle protocol and v2 check signing", () => {
  it("signs, verifies, and proves activation commands while enforcing overlap and endpoint bindings", () => {
    const nowMs = Date.now();
    const versionId = randomUUID();
    const prevId = randomUUID();
    const claims = {
      version: 1 as const,
      keyId: "key-1",
      commandId: randomUUID(),
      region,
      endpointUrl,
      activateVersionId: versionId,
      retirePreviousVersionId: prevId,
      previousExpiresAtMs: nowMs + MAX_MANAGED_PROBE_OVERLAP_MS,
      credentialExpiresAtMs: nowMs + 86_400_000,
      nonce: randomBytes(32).toString("base64url"),
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS,
    };

    const signed = signManagedProbeActivationCommand(claims, privateKey, nowMs);
    expect(verifyManagedProbeActivationCommand(signed, apiPublicKeys, nowMs)).toEqual(claims);
    expect(verifyManagedProbeActivationCommand(signed, apiPublicKeys, nowMs + MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS + 1)).toBeNull();
    expect(verifyManagedProbeActivationCommand({ ...signed, claims: { ...claims, region: "eu-west" } }, apiPublicKeys, nowMs)).toBeNull();
    expect(verifyManagedProbeActivationCommand(signed, new Map([["key-1", otherKeys.publicKey]]), nowMs)).toBeNull();

    const binding = managedProbeActivationCommandBinding(claims, signed.signature);
    expect(binding.byteLength).toBe(32);

    const credential = randomBytes(32);
    const body = Buffer.from(JSON.stringify(signed), "utf8");
    try {
      const proof = createManagedProbeActivationProof(claims, body, credential);
      expect(verifyManagedProbeActivationProof(claims, body, credential, proof)).toBe(true);
      expect(verifyManagedProbeActivationProof(claims, Buffer.from("{}"), credential, proof)).toBe(false);
      expect(verifyManagedProbeActivationProof(claims, body, randomBytes(32), proof)).toBe(false);
    } finally {
      credential.fill(0);
      body.fill(0);
    }

    expect(() => signManagedProbeActivationCommand({
      ...claims, previousExpiresAtMs: nowMs + MAX_MANAGED_PROBE_OVERLAP_MS + 1,
    }, privateKey, nowMs)).toThrow();
    expect(() => signManagedProbeActivationCommand({
      ...claims, endpointUrl: `https://127.0.0.1/api/probe/${region}`,
    }, privateKey, nowMs)).toThrow();
  });

  it("enforces revocation command version/decommission invariants", () => {
    const nowMs = Date.now();
    const versionId = randomUUID();
    const claims = {
      version: 1 as const,
      keyId: "key-1",
      commandId: randomUUID(),
      region,
      endpointUrl,
      credentialVersionId: versionId,
      decommission: false,
      nonce: randomBytes(32).toString("base64url"),
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + MANAGED_PROBE_LIFECYCLE_COMMAND_MAX_AGE_MS,
    };
    const signed = signManagedProbeRevocationCommand(claims, privateKey, nowMs);
    expect(verifyManagedProbeRevocationCommand(signed, apiPublicKeys, nowMs)).toEqual(claims);
    expect(managedProbeRevocationCommandBinding(claims, signed.signature).byteLength).toBe(32);

    const decomm = signManagedProbeRevocationCommand({
      ...claims, credentialVersionId: "*", decommission: true,
    }, privateKey, nowMs);
    expect(verifyManagedProbeRevocationCommand(decomm, apiPublicKeys, nowMs)?.decommission).toBe(true);

    expect(() => signManagedProbeRevocationCommand({
      ...claims, decommission: true, credentialVersionId: versionId,
    }, privateKey, nowMs)).toThrow();
  });

  it("signs and verifies v2 probe checks bound to exact version, region, method, path, body, and replay nonce", async () => {
    const keyVersion = randomUUID();
    const credential = randomBytes(32);
    const otherCredential = randomBytes(32);
    const body = JSON.stringify({ type: "http", target: "https://example.test" });
    const path = `/api/probe/${region}`;
    const nonce = randomBytes(32).toString("base64url");
    const ts = Math.floor(Date.now() / 1000);
    const cache = new NonceReplayCache(16, 120);

    try {
      const signature = await signProbeV2(credential, {
        method: "POST", path, body, region, keyVersion, timestampSec: ts, nonce,
      });

      expect(await verifyProbeV2(credential, {
        method: "POST", path, body, region, keyVersion, timestamp: String(ts), nonce, signature, nowSec: ts,
      })).toBe(true);
      expect(await verifyProbeV2(credential, {
        method: "POST", path: "/api/probe/eu-west", body, region, keyVersion, timestamp: String(ts), nonce, signature, nowSec: ts,
      })).toBe(false);
      expect(await verifyProbeV2(credential, {
        method: "POST", path, body, region: "eu-west", keyVersion, timestamp: String(ts), nonce, signature, nowSec: ts,
      })).toBe(false);
      expect(await verifyProbeV2(credential, {
        method: "POST", path, body, region, keyVersion: randomUUID(), timestamp: String(ts), nonce, signature, nowSec: ts,
      })).toBe(false);
      expect(await verifyProbeV2(credential, {
        method: "POST", path, body: "{}", region, keyVersion, timestamp: String(ts), nonce, signature, nowSec: ts,
      })).toBe(false);
      expect(await verifyProbeV2(otherCredential, {
        method: "POST", path, body, region, keyVersion, timestamp: String(ts), nonce, signature, nowSec: ts,
      })).toBe(false);
      expect(await verifyProbeV2(credential, {
        method: "POST", path, body, region, keyVersion, timestamp: String(ts), nonce, signature, nowSec: ts + 61,
      })).toBe(false);

      expect(cache.has(region, keyVersion, nonce, ts)).toBe(false);
      cache.record(region, keyVersion, nonce, ts);
      expect(cache.has(region, keyVersion, nonce, ts + 30)).toBe(true);
      expect(cache.has(region, keyVersion, nonce, ts + 121)).toBe(false);
    } finally {
      credential.fill(0);
      otherCredential.fill(0);
    }
  });
});
