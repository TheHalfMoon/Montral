import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { operatorActionConfirmed, operatorApi, type ManagedProbeRegistration, type ManagedProbeRegistrationEvent, type ManagedProbeCredentialAuditEvent } from "../lib/operator-api";

type Props = { onFailure: (error: unknown) => string };

export type ManagedProbeStatusEntry = {
  versionId: string;
  state: "prepared" | "verified" | "active" | "retiring" | "revoked";
  enrollment: "not_requested" | "proof_verified" | "retryable";
  activationRetryable?: boolean;
  executionEnabled?: boolean;
};

const CREDENTIAL_STATE_PRIORITY: Record<ManagedProbeStatusEntry["state"], number> = {
  active: 0,
  retiring: 1,
  verified: 2,
  prepared: 3,
  revoked: 4,
};

/** Reduces audit events per versionId so delayed revocation/expiry of a prior version never masks an active replacement. */
export function inferManagedProbeCredentialStatus(
  events: readonly ManagedProbeCredentialAuditEvent[],
  registrationState: ManagedProbeRegistration["state"] = "registered",
): { versionId: string; state: ManagedProbeStatusEntry["state"]; executionEnabled: boolean } | null {
  const byVersion = new Map<string, { seq: number; state: ManagedProbeStatusEntry["state"] }>();
  for (const event of events) {
    if (
      event.action !== "credential.prepare" && event.action !== "credential.verify" &&
      event.action !== "credential.activate" && event.action !== "credential.retire" &&
      event.action !== "credential.revoke" && event.action !== "credential.revoke_ack" &&
      event.action !== "credential.expire"
    ) {
      continue;
    }
    const seq = Number(event.id.slice("credential-".length));
    const state: ManagedProbeStatusEntry["state"] =
      event.action === "credential.revoke" || event.action === "credential.revoke_ack" || event.action === "credential.expire"
        ? "revoked"
        : event.action === "credential.retire"
          ? "retiring"
          : event.action === "credential.activate"
            ? "active"
            : event.action === "credential.verify"
              ? "verified"
              : "prepared";
    const prev = byVersion.get(event.versionId);
    if (!prev || seq > prev.seq) byVersion.set(event.versionId, { seq, state });
  }
  if (!byVersion.size) return null;
  if (registrationState === "revoked") {
    const newest = [...byVersion.entries()].sort(([, a], [, b]) => b.seq - a.seq)[0]!;
    return { versionId: newest[0], state: "revoked", executionEnabled: false };
  }
  const selected = [...byVersion.entries()].sort(([, a], [, b]) =>
    CREDENTIAL_STATE_PRIORITY[a.state] - CREDENTIAL_STATE_PRIORITY[b.state] || b.seq - a.seq,
  )[0]!;
  return {
    versionId: selected[0],
    state: selected[1].state,
    executionEnabled: registrationState === "registered" && (selected[1].state === "active" || selected[1].state === "retiring"),
  };
}

/** Operator enrollment and credential lifecycle controls expose metadata only; never credentials. */
export function ManagedProbeRegistrations({ onFailure }: Props) {
  const [registrations, setRegistrations] = useState<ManagedProbeRegistration[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [region, setRegion] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [confirm, setConfirm] = useState("");
  const [pending, setPending] = useState<{ id: string; action: "suspend" | "restore" | "revoke" } | null>(null);
  const [auditFor, setAuditFor] = useState<string | null>(null);
  const [events, setEvents] = useState<ManagedProbeRegistrationEvent[]>([]);
  const [auditError, setAuditError] = useState("");
  const [credentialAuditFor, setCredentialAuditFor] = useState<string | null>(null);
  const [credentialEvents, setCredentialEvents] = useState<ManagedProbeCredentialAuditEvent[]>([]);
  const [credentialAuditError, setCredentialAuditError] = useState("");
  const [pendingCredentialRevoke, setPendingCredentialRevoke] = useState<{ id: string; versionId: string } | null>(null);
  const [credentialConfirm, setCredentialConfirm] = useState("");
  const [pendingCredentialActivate, setPendingCredentialActivate] = useState<{ id: string; versionId: string } | null>(null);
  const [activateConfirm, setActivateConfirm] = useState("");
  const [activateOverlapMin, setActivateOverlapMin] = useState("0");
  const [activateExpiresAt, setActivateExpiresAt] = useState("");
  const [credentialStatus, setCredentialStatus] = useState<Record<string, ManagedProbeStatusEntry>>({});
  const alive = useRef(true);
  const listSeq = useRef(0);
  const auditSeq = useRef(0);
  const credentialAuditSeq = useRef(0);
  const onFailureRef = useRef(onFailure);
  onFailureRef.current = onFailure;

  async function load(after?: string) {
    const seq = ++listSeq.current;
    setLoading(true); setError("");
    try {
      const page = await operatorApi.managedProbes(50, after);
      if (!alive.current || listSeq.current !== seq) return;
      setRegistrations((old) => after ? [...old, ...page.registrations] : page.registrations);
      setNext(page.nextCursor);
    } catch (e) { if (alive.current && listSeq.current === seq) setError(onFailureRef.current(e)); }
    finally { if (alive.current && listSeq.current === seq) setLoading(false); }
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; listSeq.current++; auditSeq.current++; credentialAuditSeq.current++; };
  }, []);

  async function create(e: SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !region.trim() || !displayName.trim() || !endpointUrl.trim()) return;
    setBusy(true); setError(""); setMessage("");
    try {
      await operatorApi.registerManagedProbe({ region: region.trim(), displayName: displayName.trim(), endpointUrl: endpointUrl.trim() });
      if (!alive.current) return;
      setRegion(""); setDisplayName(""); setEndpointUrl("");
      await load();
      setMessage("Managed probe metadata registered. No credential was created and monitoring remains disabled.");
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  async function transition(registration: ManagedProbeRegistration) {
    const action = pending;
    if (!action || action.id !== registration.region || confirm !== registration.region || busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      await operatorApi.transitionManagedProbe(registration.region, action.action);
      if (!alive.current) return;
      setPending(null); setConfirm("");
      if (action.action === "suspend" || action.action === "revoke") {
        setPendingCredentialActivate(null); setActivateConfirm("");
        setPendingCredentialRevoke(null); setCredentialConfirm("");
      }
      if (action.action === "revoke") {
        setCredentialStatus((old) => {
          const existing = old[registration.region];
          if (!existing) return old;
          return {
            ...old,
            [registration.region]: { ...existing, state: "revoked", activationRetryable: false, executionEnabled: false },
          };
        });
      }
      await load();
      setMessage(`Managed probe metadata ${action.action === "revoke" ? "revoked" : action.action === "suspend" ? "suspended" : "restored"}. ${action.action === "restore" ? "Metadata checks restored." : "Monitoring remains disabled."}`);
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  async function toggleAudit(id: string) {
    if (auditFor === id) { auditSeq.current++; setAuditFor(null); setEvents([]); setAuditError(""); return; }
    const seq = ++auditSeq.current;
    setAuditFor(id); setEvents([]); setAuditError("");
    try {
      const result = await operatorApi.managedProbeAudit(id);
      if (alive.current && auditSeq.current === seq) setEvents(result.events);
    } catch (err) { if (alive.current && auditSeq.current === seq) setAuditError(onFailureRef.current(err)); }
  }

  async function toggleCredentialAudit(id: string) {
    if (credentialAuditFor === id) { credentialAuditSeq.current++; setCredentialAuditFor(null); setCredentialEvents([]); setCredentialAuditError(""); return; }
    const seq = ++credentialAuditSeq.current;
    setCredentialAuditFor(id); setCredentialEvents([]); setCredentialAuditError("");
    try {
      const result = await operatorApi.managedProbeCredentialAudit(id);
      if (alive.current && credentialAuditSeq.current === seq) {
        setCredentialEvents(result.events);
        const regState = registrations.find((r) => r.region === id)?.state ?? "registered";
        const inferred = inferManagedProbeCredentialStatus(result.events, regState);
        if (inferred) {
          setCredentialStatus((old) => ({ ...old, [id]: {
            versionId: inferred.versionId, state: inferred.state,
            enrollment: old[id]?.versionId === inferred.versionId ? old[id].enrollment : "not_requested",
            executionEnabled: inferred.executionEnabled,
          } }));
        }
      }
    } catch (err) { if (alive.current && credentialAuditSeq.current === seq) setCredentialAuditError(onFailureRef.current(err)); }
  }

  async function prepareCredential(id: string) {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await operatorApi.prepareManagedProbeCredential(id);
      if (!alive.current) return;
      setPendingCredentialActivate(null); setActivateConfirm("");
      setCredentialStatus((old) => {
        const prior = old[id];
        return { ...old, [id]: { versionId: result.credentialVersionId, state: result.credentialState,
          enrollment: prior?.versionId === result.credentialVersionId ? prior.enrollment : "not_requested",
          executionEnabled: prior?.versionId === result.credentialVersionId ? prior.executionEnabled : false } };
      });
      setMessage(`Credential ${result.credentialState} for ${id} (version ${result.credentialVersionId}). Monitoring remains inactive until activated.`);
      if (credentialAuditFor === id) await toggleCredentialAuditRefresh(id);
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  async function revokeCredential(id: string) {
    const pending = pendingCredentialRevoke;
    if (busy || !pending || pending.id !== id || credentialConfirm !== pending.versionId) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await operatorApi.revokeManagedProbeCredential(id, pending.versionId);
      if (!alive.current) return;
      setCredentialStatus((old) => ({ ...old, [id]: { versionId: result.credentialVersionId, state: "revoked", enrollment: "not_requested", activationRetryable: false, executionEnabled: false } }));
      setPendingCredentialRevoke(null); setCredentialConfirm("");
      setPendingCredentialActivate(null); setActivateConfirm("");
      setMessage(`Credential version ${result.credentialVersionId} was revoked on the Montral control plane and queued for remote probe invalidation.`);
      if (credentialAuditFor === id) await toggleCredentialAuditRefresh(id);
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  async function enrollProbe(id: string) {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await operatorApi.enrollManagedProbe(id);
      if (!alive.current) return;
      const state = result.enrollmentState === "proof_verified" ? "verified" : "prepared";
      setCredentialStatus((old) => ({ ...old, [id]: { versionId: result.credentialVersionId, state, enrollment: result.enrollmentState, executionEnabled: false } }));
      setMessage(result.enrollmentState === "proof_verified"
        ? `Enrollment proof verified for ${id} (version ${result.credentialVersionId}). The credential remains inactive until activated.`
        : `Enrollment for ${id} is retryable (version ${result.credentialVersionId}). The credential remains inactive; monitoring is disabled.`);
      if (credentialAuditFor === id) await toggleCredentialAuditRefresh(id);
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  function validOverlapMinutes(raw: string): number | null {
    if (!/^\d+$/.test(raw.trim())) return null;
    const mins = Number(raw.trim());
    return Number.isSafeInteger(mins) && mins >= 0 && mins <= 15 ? mins * 60_000 : null;
  }

  async function activateCredential(id: string) {
    const pendingAct = pendingCredentialActivate;
    const overlapMs = validOverlapMinutes(activateOverlapMin);
    if (busy || !pendingAct || pendingAct.id !== id || activateConfirm !== pendingAct.versionId || overlapMs === null) return;
    const trimmedExpiry = activateExpiresAt.trim();
    if (trimmedExpiry && !Number.isFinite(Date.parse(trimmedExpiry))) {
      setError("Credential expiry must be a valid ISO timestamp.");
      return;
    }
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await operatorApi.activateManagedProbeCredential(id, pendingAct.versionId, {
        overlapMs,
        ...(trimmedExpiry ? { expiresAt: trimmedExpiry } : {}),
      });
      if (!alive.current) return;
      if ("credentialState" in result) {
        setCredentialStatus((old) => ({
          ...old,
          [id]: { versionId: result.credentialVersionId, state: "active", enrollment: "proof_verified", activationRetryable: false, executionEnabled: true },
        }));
        setPendingCredentialActivate(null); setActivateConfirm(""); setActivateOverlapMin("0"); setActivateExpiresAt("");
        setMessage(`Credential version ${result.credentialVersionId} activated for ${id}${result.previousVersionId ? ` (previous ${result.previousVersionId} ${result.previousState})` : ""}.`);
      } else {
        setCredentialStatus((old) => ({
          ...old,
          [id]: { ...(old[id] ?? { versionId: result.credentialVersionId, state: "verified", enrollment: "proof_verified" }), activationRetryable: true, executionEnabled: false },
        }));
        setMessage(`Activation for ${id} is retryable (version ${result.credentialVersionId}). Retry activation with the same parameters.`);
      }
      if (credentialAuditFor === id) await toggleCredentialAuditRefresh(id);
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  async function syncRevocations(id: string) {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await operatorApi.syncManagedProbeRevocations(id);
      if (!alive.current) return;
      setMessage(`Synced pending revocations for ${id}: ${result.synced} acknowledged, ${result.remaining} remaining.`);
      if (credentialAuditFor === id) await toggleCredentialAuditRefresh(id);
    } catch (err) { if (alive.current) setError(onFailureRef.current(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  async function toggleCredentialAuditRefresh(id: string) {
    const seq = ++credentialAuditSeq.current;
    try {
      const result = await operatorApi.managedProbeCredentialAudit(id);
      if (alive.current && credentialAuditSeq.current === seq) {
        setCredentialEvents(result.events);
        const regState = registrations.find((r) => r.region === id)?.state ?? "registered";
        const inferred = inferManagedProbeCredentialStatus(result.events, regState);
        if (inferred) {
          setCredentialStatus((old) => ({ ...old, [id]: {
            versionId: inferred.versionId, state: inferred.state,
            enrollment: old[id]?.versionId === inferred.versionId ? old[id].enrollment : "not_requested",
            activationRetryable: old[id]?.versionId === inferred.versionId ? old[id].activationRetryable : false,
            executionEnabled: inferred.executionEnabled,
          } }));
        }
      }
    } catch (err) { if (alive.current && credentialAuditSeq.current === seq) setCredentialAuditError(onFailureRef.current(err)); }
  }

  return <section className="card sect" aria-label="Managed probe registrations">
    <h2>Managed probe registrations</h2>
    <p className="muted">Registration stores metadata only. Operators may separately prepare a credential and request enrollment proof. Those steps never enable monitoring or prove probe software identity; deployment-configured probes continue to run independently.</p>
    <form onSubmit={(e) => void create(e)} style={{ display: "grid", gap: 10 }}>
      <h3>Register metadata</h3>
      <label className="fld">Region ID
        <input className="in" maxLength={24} autoComplete="off" value={region} onChange={(e) => setRegion(e.target.value)} />
      </label>
      <label className="fld">Display name
        <input className="in" maxLength={60} autoComplete="off" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </label>
      <label className="fld">HTTPS probe endpoint
        <input className="in" maxLength={2048} type="url" autoComplete="url" placeholder="https://probe.example/api/probe/region-id" value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} />
      </label>
      <div><button className="btn" type="submit" disabled={busy || !region.trim() || !displayName.trim() || !endpointUrl.trim()}>{busy ? "Saving..." : "Register metadata"}</button></div>
    </form>
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 16 }}>
      <h3 style={{ margin: 0, flex: 1 }}>Registered regions</h3>
      <button className="btn sm" type="button" disabled={busy || loading} onClick={() => void load()}>Refresh</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {loading ? <p role="status">Loading managed probe registrations...</p> : registrations.length === 0 ? <p className="muted">No managed probe metadata is registered.</p> :
      <div style={{ display: "grid", gap: 12 }}>
        {registrations.map((registration) => <article key={registration.region} style={{ borderTop: "1px solid var(--line)", paddingTop: 12 }}>
          <div className="kv">
            <div><span>Region</span><b>{registration.displayName} <small className="muted">({registration.region})</small></b></div>
            <div><span>Registration state</span><b>{registration.state}</b></div>
            <div><span>Endpoint</span><b className="mono" style={{ overflowWrap: "anywhere" }}>{registration.endpointUrl}</b></div>
            <div><span>Monitoring</span><b>{registration.state === "registered" && (registration.executionEnabled || credentialStatus[registration.region]?.executionEnabled) ? "Enabled" : "Disabled"}</b></div>
          </div>
          <p className="muted">Updated {new Date(registration.updatedAt).toLocaleString()} by {registration.updatedBy}.</p>
          <section aria-label={`Managed credential controls for ${registration.region}`}>
            <h4>Managed credential</h4>
            <p className="muted">
              Credential state: {credentialStatus[registration.region]?.state ?? "not loaded"}.{" "}
              {credentialStatus[registration.region]?.versionId
                ? `Version ${credentialStatus[registration.region]!.versionId}. `
                : "Prepare a credential to load its non-secret version metadata. "}
              {registration.state === "registered" && credentialStatus[registration.region]?.state === "active"
                ? "Opt-in v2 runtime execution enabled."
                : registration.state === "suspended" && credentialStatus[registration.region]?.state === "active"
                  ? "Execution paused while registration is suspended."
                  : "Execution is inactive until a verified credential is activated with MANAGED_PROBE_ACTIVATION_ENABLED=true."}
            </p>
            {credentialStatus[registration.region]?.enrollment === "retryable" && <p role="status">The last enrollment request did not confirm proof. Retry enrollment; the same prepared version remains inactive.</p>}
            {credentialStatus[registration.region]?.activationRetryable && <p role="status">The last activation request did not confirm probe activation. Retry activation cleanly replaying the same command.</p>}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="btn sm" type="button" disabled={busy || registration.state !== "registered"} onClick={() => void prepareCredential(registration.region)}>Prepare credential</button>
              <button className="btn sm" type="button" disabled={busy || registration.state !== "registered" || !credentialStatus[registration.region] || credentialStatus[registration.region].state === "revoked"} onClick={() => void enrollProbe(registration.region)}>Request enrollment</button>
              <button className="btn sm" type="button" disabled={busy || registration.state !== "registered" || credentialStatus[registration.region]?.state !== "verified"} onClick={() => {
                const current = credentialStatus[registration.region];
                if (!current) return;
                setPendingCredentialRevoke(null); setCredentialConfirm("");
                setPendingCredentialActivate({ id: registration.region, versionId: current.versionId });
                setActivateConfirm(""); setActivateOverlapMin("0"); setActivateExpiresAt("");
              }}>Activate credential</button>
              {registration.state !== "revoked" && credentialStatus[registration.region]?.state !== undefined && credentialStatus[registration.region]?.state !== "revoked" &&
                <button className="btn sm" type="button" disabled={busy} onClick={() => {
                  const current = credentialStatus[registration.region];
                  if (!current) return;
                  setPendingCredentialActivate(null); setActivateConfirm("");
                  setPendingCredentialRevoke({ id: registration.region, versionId: current.versionId }); setCredentialConfirm("");
                }}>Revoke credential version</button>}
              <button className="btn sm" type="button" disabled={busy} onClick={() => void syncRevocations(registration.region)}>Sync revocations</button>
            </div>
            {pendingCredentialActivate?.id === registration.region && <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
              <p className="muted">Activates the verified credential after probe-side possession proof. Requires deployment configuration <code>MANAGED_PROBE_ACTIVATION_ENABLED=true</code>.</p>
              <label className="fld">Rotation overlap (0–15 minutes)
                <input className="in" inputMode="numeric" value={activateOverlapMin} onChange={(e) => setActivateOverlapMin(e.target.value)} />
              </label>
              <label className="fld">Optional expiry (ISO-8601 UTC timestamp)
                <input className="in" autoComplete="off" spellCheck={false} placeholder="2027-01-01T00:00:00Z" value={activateExpiresAt} onChange={(e) => setActivateExpiresAt(e.target.value)} />
              </label>
              <label className="fld">Type the exact credential version to activate <strong className="mono">{pendingCredentialActivate.versionId}</strong>
                <input className="in" autoComplete="off" spellCheck={false} value={activateConfirm} onChange={(e) => setActivateConfirm(e.target.value)} />
              </label>
              <button className="btn" type="button" disabled={busy || activateConfirm !== pendingCredentialActivate.versionId || validOverlapMinutes(activateOverlapMin) === null} onClick={() => void activateCredential(registration.region)}>Confirm credential activation</button>
              <button className="btn sm" type="button" disabled={busy} onClick={() => { setPendingCredentialActivate(null); setActivateConfirm(""); }}>Cancel activation</button>
            </div>}
            {pendingCredentialRevoke?.id === registration.region && <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
              <p className="muted">This revokes the credential version, invalidates any open enrollment/activation grants, and queues remote probe revocation in the durable outbox.</p>
              <label className="fld">Type the exact credential version to confirm <strong className="mono">{pendingCredentialRevoke.versionId}</strong>
                <input className="in" autoComplete="off" spellCheck={false} value={credentialConfirm} onChange={(e) => setCredentialConfirm(e.target.value)} />
              </label>
              <button className="btn" type="button" disabled={busy || credentialConfirm !== pendingCredentialRevoke.versionId} onClick={() => void revokeCredential(registration.region)}>Confirm credential revocation</button>
              <button className="btn sm" type="button" disabled={busy} onClick={() => { setPendingCredentialRevoke(null); setCredentialConfirm(""); }}>Cancel</button>
            </div>}
          </section>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn sm" type="button" disabled={busy} aria-expanded={auditFor === registration.region} onClick={() => void toggleAudit(registration.region)}>
              {auditFor === registration.region ? "Hide registration audit" : "Registration audit"}
            </button>
            <button className="btn sm" type="button" disabled={busy} aria-expanded={credentialAuditFor === registration.region} onClick={() => void toggleCredentialAudit(registration.region)}>
              {credentialAuditFor === registration.region ? "Hide credential history" : "Credential history"}
            </button>
            {registration.state !== "revoked" && <>
              <button className="btn sm" type="button" disabled={busy} onClick={() => { setPending({ id: registration.region, action: registration.state === "suspended" ? "restore" : "suspend" }); setConfirm(""); }}>
                {registration.state === "suspended" ? "Restore metadata" : "Suspend metadata"}
              </button>
              <button className="btn sm" type="button" disabled={busy} onClick={() => { setPending({ id: registration.region, action: "revoke" }); setConfirm(""); }}>Revoke metadata</button>
            </>}
          </div>
          {auditFor === registration.region && <section aria-label={`Registration audit for ${registration.region}`}>
            <h4>Registration audit history</h4>
            {auditError ? <p role="alert">{auditError}</p> : events.length === 0 ? <p className="muted">No registration events found.</p> :
              <div style={{ overflowX: "auto" }}><table className="usage-tbl">
                <thead><tr><th>When</th><th>Action</th><th>Operator</th></tr></thead>
                <tbody>{events.map((event) => <tr key={event.id}><td>{new Date(event.createdAt).toLocaleString()}</td><td>{event.action}</td><td className="mono" style={{ overflowWrap: "anywhere" }}>{event.operatorId}</td></tr>)}</tbody>
              </table></div>}
          </section>}
          {credentialAuditFor === registration.region && <section aria-label={`Credential history for ${registration.region}`}>
            <ManagedProbeCredentialAuditView region={registration.region} events={credentialEvents} error={credentialAuditError} />
          </section>}
          {pending?.id === registration.region && <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
            <p className="muted">This changes registration metadata only. It does not enable or stop configured probe checks. Revocation is terminal.</p>
            <label className="fld">Type the exact region ID <strong className="mono">{registration.region}</strong> to confirm
              <input className="in" autoComplete="off" spellCheck={false} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </label>
            <button className="btn" type="button" disabled={busy || !operatorActionConfirmed(registration.region, confirm, "", 0)} onClick={() => void transition(registration)}>
              {pending.action === "revoke" ? "Confirm metadata revocation" : pending.action === "suspend" ? "Confirm metadata suspension" : "Confirm metadata restore"}
            </button>
          </div>}
        </article>)}
        {next && <button className="btn" type="button" disabled={busy || loading} onClick={() => void load(next)}>Load next registrations</button>}
      </div>}
  </section>;
}

export function ManagedProbeCredentialAuditView({ region, events, error }: {
  region: string; events: ManagedProbeCredentialAuditEvent[]; error: string;
}) {
  return <>
    <h4>Credential lifecycle history</h4>
    <p className="muted">This history contains version and event metadata only. It never displays credentials, ciphertext, encryption nonces, or enrollment tokens; history does not mean monitoring is enabled.</p>
    {error ? <p role="alert">{error}</p> : events.length === 0 ? <p className="muted">No credential lifecycle events found for {region}.</p> :
      <div style={{ overflowX: "auto" }}><table className="usage-tbl">
        <thead><tr><th>When</th><th>Action</th><th>Version</th><th>Actor</th></tr></thead>
        <tbody>{events.map((event) => <tr key={event.id}><td>{new Date(event.createdAt).toLocaleString()}</td><td>{event.action}</td><td className="mono" style={{ overflowWrap: "anywhere" }}>{event.versionId}</td><td className="mono" style={{ overflowWrap: "anywhere" }}>{event.actorId}</td></tr>)}</tbody>
      </table></div>}
  </>;
}
