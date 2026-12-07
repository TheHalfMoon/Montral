import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { TLSSocket } from "node:tls";
import { NonceReplayCache } from "../../api/src/probe-protocol";
import { handleProbe } from "./handler";
import {
  handleManagedProbeActivation,
  handleManagedProbeEnrollment,
  handleManagedProbeRevocation,
  type ManagedProbeEnrollmentReceiverConfig,
} from "./managed-enrollment-receiver";
import { send, toRequest } from "./node-adapter";

/** Node probe server. Existing startup remains HTTP; managed lifecycle endpoints require an explicitly configured HTTPS listener. */
export function createProbeServer(o: {
  secret: string | undefined;
  previousSecret?: string;
  previousExpiresAt?: string;
  region?: string;
  /** Dormant unless explicitly injected by a caller; default application startup never supplies this option. */
  managedEnrollment?: ManagedProbeEnrollmentReceiverConfig;
  /** A managed receiver must terminate TLS in this process; forwarded-proto headers are never trusted. */
  managedEnrollmentTls?: { key: string | Buffer; cert: string | Buffer };
}): HttpServer | HttpsServer {
  if (o.managedEnrollment && !o.managedEnrollmentTls) {
    throw new Error("Managed probe enrollment requires a TLS listener");
  }
  if (o.managedEnrollment && o.managedEnrollment.credentialStore.regionId !== o.managedEnrollment.region) {
    throw new Error("Managed probe enrollment store identity does not match receiver region");
  }
  const nonceCache = o.managedEnrollment ? new NonceReplayCache() : undefined;
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const request = await toRequest(req);
      if (request === "too-large") {
        res.statusCode = 413;
        res.end('{"error":"Request too large"}');
        return;
      }
      const pathname = new URL(request.url).pathname;
      const lifecycle = /^\/api\/probe\/[^/]+\/(enroll|activate|revoke)$/.exec(pathname);
      if (lifecycle) {
        const encrypted = req.socket instanceof TLSSocket && req.socket.encrypted;
        const action = lifecycle[1];
        const result = o.managedEnrollment
          ? action === "enroll"
            ? await handleManagedProbeEnrollment(request, o.managedEnrollment, encrypted)
            : action === "activate"
              ? await handleManagedProbeActivation(request, o.managedEnrollment, encrypted)
              : await handleManagedProbeRevocation(request, o.managedEnrollment, encrypted)
          : new Response('{"error":"Enrollment unavailable"}', { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
        await send(res, result);
        return;
      }
      await send(res, await handleProbe(request, {
        ...o,
        region: o.region ?? o.managedEnrollment?.region,
        managedCredentialStore: o.managedEnrollment?.credentialStore,
        nonceCache,
      }));
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.statusCode = 500;
      res.end('{"error":"Probe failed"}');
    }
  };
  const server = o.managedEnrollmentTls
    ? createHttpsServer(o.managedEnrollmentTls, handleRequest)
    : createHttpServer(handleRequest);
  // a check request is a few hundred bytes: a client that dribbles one in is not a scheduler
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return server;
}
