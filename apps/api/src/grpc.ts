import type { PinnedTlsOptions } from "./pinnedfetch";
import type { CheckInput, CheckOutcome } from "./checker";
import { clip } from "./json-assertion";
import { dialEach, ipLiteral, isWorkers, strictHostPort } from "./netguard";

export const GRPC_WORKERS_UNSUPPORTED = "gRPC monitors are available on self-hosted Node deployments only";
export const MAX_GRPC_RESPONSE_BYTES = 16_384;
export const MAX_GRPC_SERVICE_LENGTH = 255;

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

/** Encodes `grpc.health.v1.HealthCheckRequest { string service = 1; }` inside a 5-byte gRPC frame. */
export function encodeGrpcHealthRequestFrame(service: string | null | undefined): Buffer {
  const trimmed = (service ?? "").trim();
  const svcBytes = trimmed ? Buffer.from(trimmed, "utf8") : Buffer.alloc(0);
  const payload = svcBytes.length > 0
    ? Buffer.concat([Buffer.from([0x0a, ...encodeVarint(svcBytes.length)]), svcBytes])
    : Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = 0x00; // uncompressed
  frame.writeUInt32BE(payload.length, 1);
  if (payload.length > 0) payload.copy(frame, 5);
  return frame;
}

function readProtobufVarint(buf: Buffer, start: number, errMsg: string): { value: number; next: number } | { error: string } {
  let value = 0;
  let factor = 1;
  let i = start;
  for (let byteCount = 0; byteCount < 5; byteCount++) {
    if (i >= buf.length) return { error: errMsg };
    const b = buf[i++];
    if (byteCount === 4 && (b & 0x7f) > 0x0f) return { error: errMsg };
    value += (b & 0x7f) * factor;
    if ((b & 0x80) === 0) return { value, next: i };
    factor *= 128;
  }
  return { error: errMsg };
}

/** Decodes `grpc.health.v1.HealthCheckResponse { ServingStatus status = 1; }`. */
export function decodeGrpcHealthResponseFrame(buf: Buffer): { status: number } | { error: string } {
  if (buf.length < 5) return { error: "gRPC peer returned a truncated frame" };
  if (buf[0] !== 0x00) return { error: "Compressed gRPC responses are not supported" };
  const msgLen = buf.readUInt32BE(1);
  if (msgLen > MAX_GRPC_RESPONSE_BYTES - 5 || buf.length < 5 + msgLen) {
    return { error: "gRPC peer returned a truncated or oversized response message" };
  }
  const msg = buf.subarray(5, 5 + msgLen);
  let i = 0;
  let servingStatus = 0; // proto3 defaults field 1 = 0 (UNKNOWN) if omitted
  while (i < msg.length) {
    const keyRes = readProtobufVarint(msg, i, "Malformed gRPC protobuf tag");
    if ("error" in keyRes) return keyRes;
    i = keyRes.next;
    const key = keyRes.value;
    if (key === 0) return { error: "Malformed gRPC protobuf tag" };
    const fieldNo = key >>> 3;
    const wireType = key & 0x07;
    if (wireType === 0) {
      const valRes = readProtobufVarint(msg, i, "Malformed gRPC protobuf varint");
      if ("error" in valRes) return valRes;
      i = valRes.next;
      if (fieldNo === 1) servingStatus = valRes.value;
    } else if (wireType === 2) {
      const lenRes = readProtobufVarint(msg, i, "Malformed gRPC protobuf length");
      if ("error" in lenRes) return lenRes;
      if (lenRes.value < 0 || lenRes.next + lenRes.value > msg.length) {
        return { error: "Malformed gRPC protobuf length" };
      }
      i = lenRes.next + lenRes.value;
    } else if (wireType === 1) {
      if (i + 8 > msg.length) return { error: "Malformed gRPC protobuf fixed64 field" };
      i += 8;
    } else if (wireType === 5) {
      if (i + 4 > msg.length) return { error: "Malformed gRPC protobuf fixed32 field" };
      i += 4;
    } else {
      return { error: "Unsupported gRPC protobuf wire type" };
    }
  }
  return { status: servingStatus };
}

function grpcStatusLabel(code: number): string {
  switch (code) {
    case 0: return "UNKNOWN";
    case 1: return "SERVING";
    case 2: return "NOT_SERVING";
    case 3: return "SERVICE_UNKNOWN";
    default: return `STATUS_${code}`;
  }
}

export async function grpcCheck(m: CheckInput, started: number, tlsOpts?: PinnedTlsOptions): Promise<CheckOutcome> {
  if (isWorkers()) return { ok: false, error: GRPC_WORKERS_UNSUPPORTED };
  const service = m.grpcService ?? "";
  if (service.length > MAX_GRPC_SERVICE_LENGTH || /[\u0000-\u001f]/.test(service)) {
    return { ok: false, error: "Invalid gRPC service name" };
  }
  const useTls = m.grpcTls !== false;
  if (!useTls && (tlsOpts?.cert || tlsOpts?.key)) {
    return { ok: false, error: "mTLS credentials require gRPC TLS to be enabled" };
  }
  const hp = strictHostPort(m.target, useTls ? 443 : 80);
  if (!hp) return { ok: false, error: "Target must be host or host:port" };

  const http2 = await import("node:http2");
  const net = await import("node:net");
  const tls = await import("node:tls");
  const scheme = useTls ? "https" : "http";
  const bracketedHost = hp.hostname.includes(":") ? `[${hp.hostname}]` : hp.hostname;
  const authority = `${scheme}://${bracketedHost}:${hp.port}`;
  const reqFrame = encodeGrpcHealthRequestFrame(service);

  const result = await dialEach(hp.hostname, async (address, signal) => {
    const connectT0 = performance.now();
    let connectMs: number | undefined;
    let tlsMs: number | undefined;
    let ttfbMs: number | undefined;

    return new Promise<CheckOutcome>((resolve, reject) => {
      let settled = false;
      let headerStatus: string | undefined;
      let trailerStatus: string | undefined;
      let grpcMsg: string | undefined;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const session = http2.connect(authority, {
        createConnection: () => {
          if (!useTls) {
            const sock = net.connect({ host: address, port: hp.port });
            sock.once("connect", () => {
              connectMs = Math.max(0, Math.round(performance.now() - connectT0));
            });
            return sock;
          }
          const sock = tls.connect({
            host: address,
            port: hp.port,
            ...(ipLiteral(hp.hostname) ? {} : { servername: hp.hostname }),
            ALPNProtocols: ["h2"],
            rejectUnauthorized: true,
            ...(tlsOpts?.cert ? { cert: tlsOpts.cert } : {}),
            ...(tlsOpts?.key ? { key: tlsOpts.key } : {}),
            ...(tlsOpts?.ca ? { ca: tlsOpts.ca } : {}),
          });
          let connectedAt = connectT0;
          sock.once("connect", () => {
            connectedAt = performance.now();
            connectMs = Math.max(0, Math.round(connectedAt - connectT0));
          });
          sock.once("secureConnect", () => {
            tlsMs = Math.max(0, Math.round(performance.now() - connectedAt));
          });
          return sock;
        },
      });

      const finishResolve = (outcome: CheckOutcome) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        session.destroy();
        resolve(outcome);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        session.destroy();
        reject(err);
      };
      const onAbort = () => {
        finishReject(signal.reason ?? new Error("gRPC check timed out"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      session.on("error", (err) => finishReject(err));

      const req = session.request({
        ":method": "POST",
        ":path": "/grpc.health.v1.Health/Check",
        ":scheme": scheme,
        ":authority": hp.port === (useTls ? 443 : 80) ? bracketedHost : `${bracketedHost}:${hp.port}`,
        "content-type": "application/grpc",
        te: "trailers",
      });

      req.on("response", (headers) => {
        ttfbMs = Math.max(0, Math.round(performance.now() - connectT0));
        const gs = headers["grpc-status"];
        const gm = headers["grpc-message"];
        if (typeof gs === "string") headerStatus = gs;
        else if (Array.isArray(gs) && typeof gs[0] === "string") headerStatus = gs[0];
        if (typeof gm === "string") grpcMsg = gm;
        else if (Array.isArray(gm) && typeof gm[0] === "string") grpcMsg = gm[0];
      });

      req.on("trailers", (headers) => {
        const gs = headers["grpc-status"];
        const gm = headers["grpc-message"];
        if (typeof gs === "string") trailerStatus = gs;
        else if (Array.isArray(gs) && typeof gs[0] === "string") trailerStatus = gs[0];
        if (!grpcMsg) {
          if (typeof gm === "string") grpcMsg = gm;
          else if (Array.isArray(gm) && typeof gm[0] === "string") grpcMsg = gm[0];
        }
      });

      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_GRPC_RESPONSE_BYTES || (chunks.length === 0 && chunk.length > 0 && chunk[0] !== 0x00)) {
          req.close();
          finishResolve({
            ok: false,
            latencyMs: Date.now() - started,
            ...(connectMs !== undefined ? { connectMs } : {}),
            ...(tlsMs !== undefined ? { tlsMs } : {}),
            ...(ttfbMs !== undefined ? { ttfbMs } : {}),
            error: "gRPC peer returned a compressed or oversized frame",
          });
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        const latencyMs = Date.now() - started;
        const timings = {
          ...(connectMs !== undefined ? { connectMs } : {}),
          ...(tlsMs !== undefined ? { tlsMs } : {}),
          ...(ttfbMs !== undefined ? { ttfbMs } : {}),
        };
        const statusStr = trailerStatus ?? headerStatus;
        if (statusStr !== undefined && statusStr !== "0") {
          const safeMsg = grpcMsg ? `: ${clip(grpcMsg.replace(/[^\x20-\x7e]/g, " "))}` : "";
          finishResolve({ ok: false, latencyMs, ...timings, error: `gRPC status ${clip(statusStr)}${safeMsg}` });
          return;
        }
        if (statusStr === undefined && chunks.length === 0) {
          finishResolve({ ok: false, latencyMs, ...timings, error: "gRPC peer ended stream without grpc-status" });
          return;
        }
        const decoded = decodeGrpcHealthResponseFrame(Buffer.concat(chunks));
        if ("error" in decoded) {
          finishResolve({ ok: false, latencyMs, ...timings, error: decoded.error });
          return;
        }
        if (decoded.status !== 1) {
          finishResolve({
            ok: false,
            latencyMs,
            ...timings,
            error: `gRPC health status is ${grpcStatusLabel(decoded.status)}`,
          });
          return;
        }
        finishResolve({ ok: true, latencyMs, ...timings });
      });

      req.on("error", (err) => finishReject(err));
      req.end(reqFrame);
    });
  }, started + m.timeoutMs);

  return result;
}
