import { X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import type { PinnedTlsOptions } from "./pinnedfetch";
import { guardedFetch, isWorkers, readCapped } from "./netguard";
import type { ProbeCredentialKind, ProbeCredentialStored } from "@montral/repo";

export type OAuth2ClientCredentialPublic = {
  tokenUrl: string;
  clientId: string;
  scope?: string | null;
  audience?: string | null;
  tokenAuth?: "basic" | "post";
};

export type OAuth2ClientCredentialSecret = {
  clientSecret: string;
};

export type MtlsClientCertPublic = {
  certSubject?: string | null;
  certExpiresAt?: string | null;
  hasCa: boolean;
};

export type MtlsClientCertSecret = {
  clientCertPem: string;
  clientKeyPem: string;
  caCertPem?: string | null;
};

export type ProbeCredentialSecretPayload = OAuth2ClientCredentialSecret | MtlsClientCertSecret;

const INFO = new TextEncoder().encode("montral:probe-credential:v1");
const SALT = new TextEncoder().encode("montral-probe-credentials");
const keys = new Map<string, Promise<CryptoKey>>();

function deriveKey(authSecret: string): Promise<CryptoKey> {
  let k = keys.get(authSecret);
  if (!k) {
    k = (async () => {
      const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(authSecret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: SALT, info: INFO },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    if (keys.size > 4) keys.clear();
    keys.set(authSecret, k);
  }
  return k;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return btoa(bin);
}
const b64u = (b: Uint8Array) => bytesToBase64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const aad = (orgId: string, id: string, kind: ProbeCredentialKind, secretVersion: number) =>
  new TextEncoder().encode(`montral:probe-credential:v1:${orgId}:${id}:${kind}:${secretVersion}`);

export async function encryptProbeCredentialSecret(
  authSecret: string,
  orgId: string,
  id: string,
  kind: ProbeCredentialKind,
  secretVersion: number,
  payload: ProbeCredentialSecretPayload,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pt = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(orgId, id, kind, secretVersion) },
      await deriveKey(authSecret),
      pt,
    ),
  );
  return `v1.${b64u(iv)}.${b64u(ct)}`;
}

export async function decryptProbeCredentialSecret(
  authSecret: string,
  cred: ProbeCredentialStored,
): Promise<ProbeCredentialSecretPayload | null> {
  const m = /^v1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/.exec(cred.secretEnc);
  if (!m) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64u(m[1]), additionalData: aad(cred.organizationId, cred.id, cred.kind, cred.secretVersion) },
      await deriveKey(authSecret),
      fromB64u(m[2]),
    );
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pt)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (cred.kind === "oauth2_client_credentials") {
      return typeof parsed.clientSecret === "string" ? { clientSecret: parsed.clientSecret } : null;
    }
    if (typeof parsed.clientCertPem === "string" && typeof parsed.clientKeyPem === "string") {
      return {
        clientCertPem: parsed.clientCertPem,
        clientKeyPem: parsed.clientKeyPem,
        caCertPem: typeof parsed.caCertPem === "string" ? parsed.caCertPem : null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export const MAX_CERT_PEM_BYTES = 32_768;
export const MAX_KEY_PEM_BYTES = 16_384;
export const MAX_CA_PEM_BYTES = 65_536;

/** Validates PEM cert, key, and optional CA chain without leaving keys pooled in TLS state. */
export function validateMtlsBundle(certPem: string, keyPem: string, caPem?: string | null): MtlsClientCertPublic {
  if (!certPem.trim() || certPem.length > MAX_CERT_PEM_BYTES) throw new Error("Client certificate PEM must be 1 to 32768 bytes");
  if (!keyPem.trim() || keyPem.length > MAX_KEY_PEM_BYTES) throw new Error("Client private key PEM must be 1 to 16384 bytes");
  if (/ENCRYPTED/i.test(keyPem)) throw new Error("Passphrase-protected private keys are not supported");
  if (caPem && caPem.length > MAX_CA_PEM_BYTES) throw new Error("CA bundle PEM must be at most 65536 bytes");
  try {
    createSecureContext({
      cert: certPem,
      key: keyPem,
      ...(caPem?.trim() ? { ca: caPem } : {}),
    });
  } catch {
    throw new Error("Client certificate and private key must be valid matching unencrypted PEM bundles");
  }
  try {
    const x509 = new X509Certificate(certPem);
    const expiresDate = Date.parse(x509.validTo);
    return {
      certSubject: x509.subject ? x509.subject.slice(0, 200) : null,
      certExpiresAt: Number.isFinite(expiresDate) ? new Date(expiresDate).toISOString() : null,
      hasCa: Boolean(caPem?.trim()),
    };
  } catch {
    throw new Error("Client certificate PEM could not be parsed as an X.509 certificate");
  }
}

const MAX_TOKEN_CACHE_ENTRIES = 500;
const MAX_OAUTH_TOKEN_RESPONSE_BYTES = 65_536;
const ACCESS_TOKEN_RE = /^[\x21-\x7e]{1,8192}$/;

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const tokenInFlight = new Map<string, Promise<string>>();

export function clearOAuth2TokenCache(credentialId?: string) {
  if (!credentialId) {
    tokenCache.clear();
    tokenInFlight.clear();
    return;
  }
  const prefix = `${credentialId}:`;
  for (const key of [...tokenCache.keys()]) {
    if (key.startsWith(prefix)) tokenCache.delete(key);
  }
  for (const key of [...tokenInFlight.keys()]) {
    if (key.startsWith(prefix)) tokenInFlight.delete(key);
  }
}

export async function resolveOAuth2BearerToken(
  cred: ProbeCredentialStored,
  secret: OAuth2ClientCredentialSecret,
  timeoutMs: number,
): Promise<string> {
  const pub = cred.configPublic as Partial<OAuth2ClientCredentialPublic>;
  const tokenUrl = typeof pub.tokenUrl === "string" ? pub.tokenUrl : "";
  const clientId = typeof pub.clientId === "string" ? pub.clientId : "";
  if (!tokenUrl || !clientId || !secret.clientSecret) {
    throw new Error("OAuth2 credential is incomplete");
  }
  const cacheKey = `${cred.id}:${cred.secretVersion}`;
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.token;
  }
  tokenCache.delete(cacheKey);

  let pending = tokenInFlight.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const form = new URLSearchParams();
      form.set("grant_type", "client_credentials");
      if (pub.scope?.trim()) form.set("scope", pub.scope.trim());
      if (pub.audience?.trim()) form.set("audience", pub.audience.trim());
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      };
      if (pub.tokenAuth === "post") {
        form.set("client_id", clientId);
        form.set("client_secret", secret.clientSecret);
      } else {
        const creds = bytesToBase64(new TextEncoder().encode(`${clientId}:${secret.clientSecret}`));
        headers.authorization = `Basic ${creds}`;
      }
      const boundedTimeout = Math.min(Math.max(1000, timeoutMs), 10_000);
      const { res } = await guardedFetch(
        tokenUrl,
        {
          method: "POST",
          headers,
          body: form.toString(),
          signal: AbortSignal.timeout(boundedTimeout),
        },
        { follow: false, protectBody: true },
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`OAuth2 token endpoint returned HTTP ${res.status}`);
      }
      const raw = await readCapped(res, MAX_OAUTH_TOKEN_RESPONSE_BYTES, AbortSignal.timeout(boundedTimeout));
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("OAuth2 token endpoint returned invalid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("OAuth2 token endpoint returned invalid payload");
      }
      const obj = parsed as Record<string, unknown>;
      const accessToken = typeof obj.access_token === "string" ? obj.access_token.trim() : "";
      if (!ACCESS_TOKEN_RE.test(accessToken)) {
        throw new Error("OAuth2 token endpoint returned an invalid access_token");
      }
      const tokenType = typeof obj.token_type === "string" ? obj.token_type.trim().toLowerCase() : "bearer";
      if (tokenType && tokenType !== "bearer") {
        throw new Error("OAuth2 token endpoint returned an unsupported token_type");
      }
      const expiresIn = typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in) ? obj.expires_in : 300;
      const ttlMs = Math.min(Math.max(0, (expiresIn - 30) * 1000), 3_600_000);
      if (ttlMs > 0) {
        if (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
          const oldest = tokenCache.keys().next().value;
          if (oldest) tokenCache.delete(oldest);
        }
        tokenCache.set(cacheKey, { token: accessToken, expiresAt: Date.now() + ttlMs });
      }
      return accessToken;
    })().finally(() => {
      tokenInFlight.delete(cacheKey);
    });
    tokenInFlight.set(cacheKey, pending);
  }
  return pending;
}

export type ResolvedProbeAuth = {
  headers?: Record<string, string>;
  tls?: PinnedTlsOptions;
};

/** Resolves an attached workspace credential right before executing an outbound check. */
export async function resolveProbeCredentialForCheck(
  authSecret: string,
  cred: ProbeCredentialStored,
  timeoutMs: number,
): Promise<ResolvedProbeAuth> {
  const secret = await decryptProbeCredentialSecret(authSecret, cred);
  if (!secret) {
    throw new Error("Probe credential could not be decrypted");
  }
  if (cred.kind === "oauth2_client_credentials") {
    const token = await resolveOAuth2BearerToken(cred, secret as OAuth2ClientCredentialSecret, timeoutMs);
    return { headers: { authorization: `Bearer ${token}` } };
  }
  if (isWorkers()) {
    throw new Error("mTLS client certificates require the Node runtime");
  }
  const mtls = secret as MtlsClientCertSecret;
  return {
    tls: {
      cert: mtls.clientCertPem,
      key: mtls.clientKeyPem,
      ...(mtls.caCertPem ? { ca: mtls.caCertPem } : {}),
    },
  };
}
