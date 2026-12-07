import { SkeletonRows } from "./Skeleton";
import MonitorImport from "./MonitorImport";
import { monitorState } from "../lib/domain-expiry";
import Select from "./Select";
import { t } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { ago, api, everyShort, type Channel, type EscalationPolicy, type Incident, type Monitor, type ProjectOverview } from "../lib/api";
import { pollWhileVisible } from "../lib/poll";
import { regionLocked, toggleRegion } from "../lib/regions";
import { isAllProjects } from "../lib/scope";
import { ProjectBadge, ProjectStrip, ScopeChip, useProjects } from "./AllProjects";
import { draftsOf, JourneyEditor, journeyOf, SECRET_MASK, type StepDraft } from "./BrowserJourney";
import OnboardingChecklist from "./Onboarding";
import { showOnboarding } from "../lib/onboarding";
import Modal from "./Modal";
import Segmented from "./Segmented";

const TYPE_LABEL: Record<Monitor["type"], string> = { http: "HTTP", tcp: "TCP", dns: "DNS", heartbeat: "CRON", postgres: "PG", mysql: "MYSQL", redis: "REDIS", websocket: "WS", domain: "DOMAIN", certificate: "CERT", ping: "PING", browser: "WEB" };

export function Spark({ data, status }: { data: (number | null)[]; status: string }) {
  const pts = data.filter((v): v is number => v != null);
  const color = status === "down" ? "var(--down)" : status === "degraded" ? "var(--warn)" : "var(--accent)";
  // not enough for a line yet: a dashed baseline, with a dot for the one result there is
  if (pts.length < 2) return <svg className="sp" viewBox="0 0 140 30"><path d="M0 15h140" stroke="var(--line-2)" strokeWidth="1.5" strokeDasharray="3 4" fill="none" />{pts.length === 1 && <circle cx="132" cy="15" r="3.5" fill={color} />}</svg>;
  const lo = Math.min(...pts), hi = Math.max(...pts), span = Math.max(1, hi - lo);
  const d = pts.map((v, i) => `${i ? "L" : "M"}${((i / (pts.length - 1)) * 140).toFixed(1)} ${(26 - ((v - lo) / span) * 22).toFixed(1)}`).join("");
  return <svg className="sp" viewBox="0 0 140 30" preserveAspectRatio="none"><path d={d} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" /></svg>;
}

const INTERVALS = [[60, "1 minute"], [300, "5 minutes"], [900, "15 minutes"]] as const;

/** The interval tag in the monitor list: click to pick another interval, then confirm to save it. */
function IntervalTag({ monitor, onChanged }: { monitor: Monitor; onChanged: (sec: number) => void }) {
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<number | null>(null);
  const [floor, setFloor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const close = () => { setOpen(false); setPick(null); setMsg(null); };
  useEffect(() => {
    if (!open) return;
    api.usage().then((u) => setFloor(u.metered ? (u.plan?.minIntervalSec ?? 0) : 0)).catch(() => {});
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const label = (sec: number) => t(INTERVALS.find(([v]) => v === sec)?.[1] ?? `${sec}s`);
  const save = async () => {
    if (pick == null) return;
    setBusy(true);
    try {
      const updated = await api.updateMonitor(monitor.id, { intervalSec: pick });
      onChanged(updated.intervalSec);
      setPick(null);
      setMsg({ ok: true, text: t("Interval updated") });
      setTimeout(close, 1200);
    } catch (e) {
      const x = e as Error & { code?: string };
      setMsg({ ok: false, text: x.code === "interval_not_allowed" ? t("This check interval is not available on your plan.") : x.message });
    }
    setBusy(false);
  };
  return (
    // the row is a link: clicks in here must not open the monitor
    <span className="iv" ref={ref} onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      <button type="button" className="chip iv-tag" title={t("Click to change the check interval")} onClick={() => (open ? close() : setOpen(true))}>{everyShort(monitor.intervalSec)}</button>
      {open && (
        <div className="iv-pop" role="dialog" aria-label={t("Check every")}>
          {pick == null && !msg?.ok ? (
            <>
              <b>{t("Check every")}</b>
              {INTERVALS.map(([v, l]) => {
                const locked = ((monitor.type === "domain" || monitor.type === "certificate") && (v < 3600 || v > 86400)) || (v < floor && v < monitor.intervalSec);
                return <button type="button" key={v} className={`iv-opt${v === monitor.intervalSec ? " on" : ""}`} disabled={locked || v === monitor.intervalSec} title={locked ? t("Not available on your plan") : undefined} onClick={() => { setMsg(null); setPick(v); }}>{t(l)}</button>;
              })}
            </>
          ) : pick != null ? (
            <>
              <span>{t("Check every")} {label(pick)}?</span>
              <span className="iv-acts"><button type="button" className="btn sm primary" disabled={busy} onClick={save}>{busy ? t("Saving…") : t("Confirm")}</button><button type="button" className="btn sm" disabled={busy} onClick={() => setPick(null)}>{t("Cancel")}</button></span>
            </>
          ) : null}
          {msg && <span className={msg.ok ? "iv-ok" : "err"}>{msg.ok ? "✓ " : ""}{msg.text}</span>}
        </div>
      )}
    </span>
  );
}

export default function Monitors() {
  const [items, setItems] = useState<Monitor[] | null>(null);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  // first-run checklist: counts read from the workspace, never stored progress; null until both reads answered
  const [setup, setSetup] = useState<{ channels: number; pages: number } | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [hideSetup, setHideSetup] = useState(false);
  const [open, setOpen] = useState(false);
  const [importText, setImportText] = useState<string | null>(null);
  const [tab, setTab] = useState<"all" | "up" | "down" | "paused">("all");
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  // "All projects": every project of the workspace in one read-only list, with a summary per project on top
  const everything = isAllProjects();
  const projects = useProjects();
  const [overview, setOverview] = useState<ProjectOverview[]>([]);

  const load = () => {
    api.monitors().then(setItems).catch(() => {});
    api.incidents().then(setIncidents).catch(() => {});
    if (everything) api.projectOverview().then(setOverview).catch(() => {});
  };
  useEffect(() => {
    let generation = 0;
    const loadSetup = () => {
      const current = ++generation;
      if (everything) return;
      Promise.all([api.channels(), api.statusPages()])
        .then(([channels, pages]) => { if (current === generation) setSetup({ channels: channels.length, pages: pages.length }); })
        .catch(() => {});
      // Do not reveal the compact checklist before its per-user server preference arrives:
      // hiding it late after a refresh would cause a visible layout shift.
      api.me().then(async (m) => {
        const dismissed = await api.onboardingDismissed().then((r) => r.dismissed).catch(() => false);
        if (current === generation) { setHideSetup(dismissed); setOrgId(m.organization.id); }
      }).catch(() => {});
    };
    loadSetup();
    const onScope = () => {
      setOrgId(null); setSetup(null); setHideSetup(false);
      loadSetup();
    };
    window.addEventListener("montral:scope", onScope);
    load();
    const stop = pollWhileVisible(load, 15000);
    return () => { generation++; window.removeEventListener("montral:scope", onScope); stop(); };
  }, []);
  // "/" focuses the search box (⌘K / Ctrl+K is the app-wide command menu); ignored while typing in a field
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
      if (e.key === "/" && !typing && !document.querySelector(".modal, .cmdk-scrim") && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); document.getElementById("mon-search")?.focus(); }
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, []);

  const all = items ?? [];
  const domainAttention = (m: Monitor) => m.type === "domain" && !m.paused && m.status !== "pending" && monitorState(m).tone !== "up";
  const down = all.filter((m) => m.status === "down" || domainAttention(m));
  const paused = all.filter((m) => m.paused);
  const upN = all.filter((m) => (m.status === "up" || m.status === "degraded") && !domainAttention(m)).length;
  const withUp = all.filter((m) => m.uptime24h != null);
  const avgUp = withUp.length ? withUp.reduce((a, m) => a + (m.uptime24h as number), 0) / withUp.length : null;
  const withLat = all.filter((m) => m.avgLatency24h != null);
  const avgLat = withLat.length ? Math.round(withLat.reduce((a, m) => a + (m.avgLatency24h as number), 0) / withLat.length) : null;
  const openInc = incidents.filter((i) => i.status !== "resolved");
  const shown = all.filter((m) => {
    if (tab === "up" && (!(m.status === "up" || m.status === "degraded") || domainAttention(m))) return false;
    if (tab === "down" && m.status !== "down" && !domainAttention(m)) return false;
    if (tab === "paused" && !m.paused) return false;
    const n = q.trim().toLowerCase();
    if (tag && !(m.tags ?? []).includes(tag)) return false;
    return !n || m.name.toLowerCase().includes(n) || m.target.toLowerCase().includes(n) || (m.tags ?? []).some((x) => x.toLowerCase().includes(n));
  });
  const allTags = [...new Set(all.flatMap((m) => m.tags ?? []))].sort();

  async function importFile(file: File) {
    setNote(null);
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error(t("Import files must be at most 4 MiB"));
      const raw = await file.text();
      JSON.parse(raw);
      setImportText(raw);
    } catch (e) { setNote({ ok: false, text: `${t("Import failed")}: ${(e as Error).message}` }); }
  }
  const tabs: ["all" | "up" | "down" | "paused", string, number][] = [["all", "All", all.length], ["up", "Up", upN], ["down", "Down", down.length], ["paused", "Paused", paused.length]];

  return (
    <>
      <div className="ph">
        <div>
          <h1>{t("Monitors")}{everything && <ScopeChip />}</h1>
          <p className="muted">
            {items === null ? t("Loading…") : down.length ? `${down.length} ${t(down.some((m) => m.type === "domain") ? "checks need attention" : "down right now")}` : all.length ? t("Everything is up.") : t("Nothing is being watched yet.")}
          </p>
        </div>
        {!everything && <div className="acts">
          <input id="mon-import" type="file" accept="application/json,.json" hidden aria-label={t("Import monitors JSON")} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) importFile(f); }} />
          <button className="btn" onClick={() => document.getElementById("mon-import")?.click()}>{t("Import")}</button>
          {all.length > 0 && <a className="btn" href="/api/monitors/export" download="montral-monitors.json">{t("Export")}</a>}
          <button className="btn primary" onClick={() => setOpen(true)}>{t("+ New monitor")}</button>
        </div>}
      </div>
      {importText !== null && <MonitorImport raw={importText} onClose={() => setImportText(null)} onImported={() => { load(); window.dispatchEvent(new Event("montral:changed")); }} />}
      {everything && <p className="muted" style={{ marginTop: -10, marginBottom: 16 }}>{t("Read-only overview. Choose a project to make changes.")}</p>}
      {everything && <ProjectStrip rows={overview} />}

      {note && <p className={note.ok ? "muted" : "err"} style={{ marginBottom: 12 }}>{note.text} <button className="btn sm" onClick={() => setNote(null)}>{t("Dismiss")}</button></p>}

      {openInc.length > 0 && (
        <div className="alert">
          <span className="ai"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3.5 2.8 19.5h18.4L12 3.5z" /><path d="M12 10v4.5M12 17.4v.1" /></svg></span>
          <div className="alert-t">
            <b>{openInc.length > 1 ? `${openInc.length} ${t("open incidents")}` : openInc[0].title}</b>
            <span> {openInc.length === 1 && openInc[0].monitorName ? `${openInc[0].monitorName} · ` : ""}{t("started")} {ago(openInc[0].startedAt)}</span>
          </div>
          <a className="btn sm" href={openInc.length === 1 ? `/app/incidents/${openInc[0].id}` : "/app/incidents"}>{t("View incident")}</a>
        </div>
      )}

      {items && items.length > 0 && (
        <div className="kp">
          <div className="card"><small>{t("Monitors up")}</small><b>{upN}<u>/ {all.length}</u></b><div className={`d ${down.length ? "bad" : ""}`}>{down.length ? `${down.length} ${t("down")}` : t("All operational")}</div></div>
          <div className="card"><small>{t("Uptime 24h")}</small><b>{avgUp == null ? "—" : avgUp.toFixed(2)}<u>%</u></b><div className="d faint">{t("Average across monitors")}</div></div>
          <div className="card"><small>{t("Avg latency")}</small><b>{avgLat ?? "—"}<u>ms</u></b><div className="d faint">{t("Last 24 hours")}</div></div>
          <div className="card"><small>{t("Open incidents")}</small><b>{openInc.length}</b><div className={`d ${openInc.length ? "bad" : ""}`}>{openInc.length ? t("Needs attention") : t("None")}</div></div>
        </div>
      )}

      {items === null ? (
        <div className="card tbl mon-tbl">
          <div className="tr th"><span>{t("Monitor")}</span><span>{t("Status")}</span><span className="spk">{t("Response")}</span><span>{t("Uptime 24h")}</span><span>{t("Latency")}</span><span>{t("Checked")}</span></div>
          <SkeletonRows cols={6} cellClass={(c) => (c === 2 ? "spk" : undefined)} />
        </div>
      ) : items.length === 0 && everything ? (
        <div className="empty"><h3 style={{ fontSize: 28 }}>{t("No monitors yet")}</h3><p className="muted">{t("Choose a project to add the first one.")}</p></div>
      ) : items.length === 0 ? (
        <div className="onb-wrap">
          <OnboardingChecklist counts={{ monitors: 0, channels: setup?.channels ?? 0, statusPages: setup?.pages ?? 0 }} onAddMonitor={() => setOpen(true)} />
          <div className="empty">
            <h3 style={{ fontSize: 26 }}>{t("No monitors yet")}</h3>
            <p className="muted" style={{ margin: "6px 0 18px" }}>{t("Add a URL and we’ll check it every minute.")}</p>
            <button className="btn primary" onClick={() => setOpen(true)}>{t("+ Add your first monitor")}</button>
          </div>
        </div>
      ) : (
        <>
          <div className="tool">
            <div className="ftabs">
              {tabs.map(([k, label, n]) => (
                <button key={k} className={`tab ${tab === k ? "on" : ""}`} onClick={() => setTab(k)}>{t(label)} {items !== null && <em>{n}</em>}</button>
              ))}
            </div>
            <label className="search">
              <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
              <input id="mon-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search monitors…")} aria-label={t("Search monitors")} />
              <kbd>/</kbd>
            </label>
          </div>
          {allTags.length > 0 && (
            <div className="ftabs" style={{ marginBottom: 12, flexWrap: "wrap" }}>
              <button className={`tab ${tag === "" ? "on" : ""}`} onClick={() => setTag("")}>{t("All tags")}</button>
              {allTags.map((x) => <button key={x} className={`tab ${tag === x ? "on" : ""}`} onClick={() => setTag(tag === x ? "" : x)}>{x}</button>)}
            </div>
          )}
          <div className="card tbl mon-tbl">
            <div className="tr th"><span>{t("Monitor")}</span><span>{t("Status")}</span><span className="spk">{t("Response")}</span><span>{t("Uptime 24h")}</span><span>{t("Latency")}</span><span>{t("Checked")}</span></div>
            {shown.map((m) => (
              <a className="tr" key={m.id} href={`/app/monitors/${m.id}`}>
                <div className="nm">
                  <span className="chip">{TYPE_LABEL[m.type]}</span>
                  {everything || m.type === "heartbeat" ? <span className="chip" title={t("Check interval")}>{everyShort(m.intervalSec)}</span> : <IntervalTag monitor={m} onChanged={(sec) => setItems((xs) => xs && xs.map((x) => (x.id === m.id ? { ...x, intervalSec: sec } : x)))} />}
                  <div style={{ minWidth: 0 }}><b>{m.name}</b><small>{everything && <ProjectBadge id={m.projectId} projects={projects} />}{m.target || m.type}{(m.tags ?? []).length > 0 && ` · ${(m.tags ?? []).map((x) => `#${x}`).join(" ")}`}</small></div>
                </div>
                <span><span className={`pill ${monitorState(m).tone}`}>{t(monitorState(m).label)}</span></span>
                <span className="spk"><Spark data={m.spark ?? []} status={m.status} /></span>
                <span className="num">{m.uptime24h == null ? "—" : `${m.uptime24h}%`}</span>
                <span className="num">{m.avgLatency24h == null ? "—" : `${m.avgLatency24h} ms`}</span>
                <span className="muted">{ago(m.lastCheckedAt)}</span>
              </a>
            ))}
            {items && shown.length === 0 && <div className="tr"><span className="muted">{t("No monitors match.")}</span></div>}
            <div className="tbl-f"><span>{shown.length} / {all.length} {t("monitors")}</span></div>
          </div>
          {/* below the list, and only once the counts and the hidden flag are both known: arriving late it never moves the
              list or the controls above it, and it never flashes in and out */}
          {setup && orgId !== null && showOnboarding({ monitors: all.length, channels: setup.channels, statusPages: setup.pages }, { allProjects: everything, dismissed: hideSetup }) && (
            <div className="onb-wrap onb-compact">
              <OnboardingChecklist counts={{ monitors: all.length, channels: setup.channels, statusPages: setup.pages }} onAddMonitor={() => setOpen(true)}
                onDismiss={() => {
                  // Hide only after the preference commits, so a refresh cannot lose the choice.
                  api.dismissOnboarding()
                    .then(() => setHideSetup(true))
                    .catch(() => setNote({ ok: false, text: t("Could not save onboarding preference. Please try again.") }));
                }} />
            </div>
          )}
        </>
      )}
      {open && !everything && <MonitorForm onClose={() => setOpen(false)} onSaved={() => { setOpen(false); load(); window.dispatchEvent(new Event("montral:changed")); }} />}
    </>
  );
}

const REDIRECTS = [301, 302, 303, 307, 308];
const STATUS_NAMES: Record<number, string> = {
  200: "OK (any 2xx)", 201: "Created", 202: "Accepted", 204: "No Content",
  301: "Moved Permanently", 302: "Found", 303: "See Other", 307: "Temporary Redirect", 308: "Permanent Redirect",
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 410: "Gone", 429: "Too Many Requests",
  500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable",
};
/** The common statuses, plus whatever an existing monitor already expects (it may predate the list). */
const statusOptions = (current: number) =>
  [...new Set([...Object.keys(STATUS_NAMES).map(Number), current])].sort((a, b) => a - b).map((n) => ({ value: n, label: STATUS_NAMES[n] ? `${n} ${STATUS_NAMES[n]}` : String(n) }));

/** Types whose checks can run from a probe region (the API's PROBE_TYPES). */
const PROBED: readonly Monitor["type"][] = ["http", "tcp", "websocket"];

/** Create a monitor, or edit one when `monitor` is given (its type is fixed). */
export function MonitorForm({ monitor, onClose, onSaved }: { monitor?: Monitor; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    name: monitor?.name ?? "", type: monitor?.type ?? ("http" as Monitor["type"]), target: monitor?.target ?? "https://",
    requestBody: monitor?.requestBody ?? "", domainExpiryWarnDays: monitor?.domainExpiryWarnDays ?? 30, method: monitor?.method ?? "GET", intervalSec: monitor?.intervalSec ?? 60, expectedStatus: monitor?.expectedStatus ?? 200, expectedLocation: monitor?.expectedLocation ?? "", failureThreshold: monitor?.failureThreshold ?? 3,
    keyword: monitor?.keyword ?? "", wsMessage: monitor?.wsMessage ?? "", keywordMode: monitor?.keywordMode ?? ("contains" as "contains" | "absent"),
    jsonPath: monitor?.jsonPath ?? "", jsonExpected: monitor?.jsonExpected ?? "", jsonMatch: monitor?.jsonMatch ?? ("equals" as "equals" | "contains" | "exists"),
    dnsRecordType: monitor?.dnsRecordType ?? "A", dnsExpectedValue: monitor?.dnsExpectedValue ?? "", dnsMatchMode: monitor?.dnsMatchMode ?? "exact",
    recoveryThreshold: monitor?.recoveryThreshold ?? 1,
    graceSec: monitor?.graceSec ?? 0, channelIds: monitor?.channelIds ?? ([] as string[]),
    slowThresholdMs: monitor?.slowThresholdMs ?? 1500, slowAlertAfter: monitor?.slowAlertAfter ?? 0,
    regions: monitor?.regions?.length ? monitor.regions : ["auto"],
    dependsOnMonitorId: monitor?.dependsOnMonitorId ?? (null as string | null), minRegionsFailing: monitor?.minRegionsFailing ?? 0,
    escalationPolicyId: monitor?.escalationPolicyId ?? (null as string | null),
    sloTargetPct: monitor?.sloTargetPct != null ? String(monitor.sloTargetPct) : "",
    sloWindowDays: monitor?.sloWindowDays ?? 30,
    expectedHeaderName: monitor?.expectedHeaderName ?? "",
    expectedHeaderValue: monitor?.expectedHeaderValue ?? "",
    maxRedirects: monitor?.maxRedirects != null ? String(monitor.maxRedirects) : "",
  });
  // the workspace's escalation policies, to pick the one this monitor follows (none: the project's escalation levels)
  const [policies, setPolicies] = useState<EscalationPolicy[]>([]);
  useEffect(() => { api.escalationPolicies().then(setPolicies).catch(() => {}); }, []);
  // the project's other monitors, to pick the one this depends on
  const [others, setOthers] = useState<Monitor[]>([]);
  useEffect(() => { api.monitors().then((l) => setOthers(l.filter((x) => x.id !== monitor?.id))).catch(() => {}); }, []);
  const [tagText, setTagText] = useState((monitor?.tags ?? []).join(", "));
  const [hdrs, setHdrs] = useState<{ k: string; v: string }[]>(Object.entries(monitor?.headers ?? {}).map(([k, v]) => ({ k, v })));
  const setHdr = (i: number, p: Partial<{ k: string; v: string }>) => setHdrs((h) => h.map((r, j) => (j === i ? { ...r, ...p } : r)));
  // browser journeys: steps, limits and write-only secrets (stored ones come back as the mask)
  const [steps, setSteps] = useState<StepDraft[]>(draftsOf(monitor?.browser));
  const [journeyTimeout, setJourneyTimeout] = useState(monitor?.browser?.timeoutMs ?? 30_000);
  const [screenshot, setScreenshot] = useState<"never" | "on_failure">(monitor?.browser?.screenshot ?? "never");
  const [secrets, setSecrets] = useState<{ k: string; v: string }[]>(Object.keys(monitor?.browserSecrets ?? {}).map((k) => ({ k, v: SECRET_MASK })));
  const [channels, setChannels] = useState<Channel[]>([]);
  useEffect(() => {
    api.channels().then((list) => {
      setChannels(list);
      // a new monitor starts out with the channels that are turned on for new monitors; they can be switched off here
      if (!monitor) setF((x) => ({ ...x, channelIds: [...new Set([...x.channelIds, ...list.filter((c) => c.autoEnable && c.enabled).map((c) => c.id)])] }));
    }).catch(() => {});
  }, []);
  const [err, setErr] = useState("");
  const [upgrade, setUpgrade] = useState<string | undefined>();
  // the plan's shortest interval (0 = no plans, nothing locked): faster presets are shown locked
  const [floor, setFloor] = useState(0);
  useEffect(() => {
    api.usage().then((u) => {
      const min = u.metered ? (u.plan?.minIntervalSec ?? 0) : 0;
      setFloor(min);
      if (!monitor && min > 60) setF((x) => ({ ...x, intervalSec: Math.max(x.intervalSec, min) }));
    }).catch(() => {});
  }, []);
  // where checks can run from on this deployment; with only `auto` the whole section stays out of the form
  const [places, setPlaces] = useState<{ id: string; name: string; enabled?: boolean }[]>([]);
  const [maxRegions, setMaxRegions] = useState(1);
  useEffect(() => {
    api.regions().then((r) => { setPlaces(r.regions); setMaxRegions(r.maxPerMonitor ?? Infinity); }).catch(() => {});
  }, []);
  const [regionsOpen, setRegionsOpen] = useState(false);
  const known = new Set(places.map((p) => p.id));
  // a saved region this deployment no longer offers stays listed so it can be switched off
  const choices: { id: string; name: string; enabled?: boolean }[] = [...places, ...(monitor?.regions ?? []).filter((r) => !known.has(r)).map((id) => ({ id, name: id, enabled: false }))];
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  const bodyBytes = new TextEncoder().encode(f.requestBody).byteLength;
  const bodyTooLarge = f.type === "http" && !["GET", "HEAD"].includes(f.method) && bodyBytes > 16384;

  async function submit(e: React.SyntheticEvent) {
    e.preventDefault();
    if (bodyTooLarge) { setErr(t("Request body exceeds 16 KiB.")); return; }
    setBusy(true);
    setErr("");
    setUpgrade(undefined);
    try {
      const headers = f.type === "http" || f.type === "websocket" ? Object.fromEntries(hdrs.filter((r) => r.k.trim()).map((r) => [r.k.trim(), r.v])) : {};
      const tags = [...new Set(tagText.split(/[,，\n]/).map((x) => x.trim().replace(/^#/, "")).filter(Boolean))];
      const { regions, dnsRecordType, dnsExpectedValue, dnsMatchMode, sloTargetPct, sloWindowDays, expectedHeaderName, expectedHeaderValue, maxRedirects, ...rest } = f;
      // only http, tcp and websocket checks can run from a region; leaving the field out keeps the stored value
      const probed = PROBED.includes(f.type) && places.length > 1;
      // http only; an empty path clears the assertion, and a blank expected value is "not given" (the API then asks for one)
      const jsonPath = f.type === "http" ? f.jsonPath.trim() : "";
      const jsonAssertion = jsonPath
        ? { jsonPath, jsonMatch: f.jsonMatch, jsonExpected: f.jsonMatch !== "exists" && f.jsonExpected !== "" ? f.jsonExpected : null }
        : { jsonPath: null, jsonMatch: "equals" as const, jsonExpected: null };
      const hdrName = f.type === "http" ? expectedHeaderName.trim() : "";
      const hdrAssertion = hdrName
        ? { expectedHeaderName: hdrName, expectedHeaderValue: expectedHeaderValue.trim() ? expectedHeaderValue : null }
        : { expectedHeaderName: null, expectedHeaderValue: null };
      const parsedMaxRedirects = f.type === "http" && maxRedirects.trim() !== "" ? Number(maxRedirects) : null;
      const parsedSlo = sloTargetPct.trim() !== "" ? Number(sloTargetPct) : null;
      const sloFields = parsedSlo != null && !Number.isNaN(parsedSlo)
        ? { sloTargetPct: parsedSlo, sloWindowDays: Number(sloWindowDays) || 30 }
        : { sloTargetPct: null, sloWindowDays: null };
      const payload = { ...rest, requestBody: f.type === "http" && !["GET", "HEAD"].includes(f.method) && f.requestBody ? f.requestBody : null, ...(f.type === "dns" ? { dnsRecordType, dnsExpectedValue, dnsMatchMode } : {}), ...(probed ? { regions } : {}), tags, headers, keyword: (f.type === "http" || f.type === "websocket") && f.keyword ? f.keyword : null, wsMessage: f.type === "websocket" && f.wsMessage ? f.wsMessage : null, expectedLocation: f.type === "http" && REDIRECTS.includes(f.expectedStatus) && f.expectedLocation.trim() ? f.expectedLocation.trim() : null, ...jsonAssertion, ...hdrAssertion, maxRedirects: parsedMaxRedirects, ...sloFields };
      const browser = f.type === "browser" ? { browser: journeyOf(steps, journeyTimeout, screenshot), browserSecrets: Object.fromEntries(secrets.filter((r) => r.k.trim() && r.v).map((r) => [r.k.trim(), r.v])) } : {};
      Object.assign(payload, browser);
      if (monitor) {
        const { type: _t, ...patch } = payload;
        await api.updateMonitor(monitor.id, patch);
      } else await api.createMonitor(payload);
      onSaved();
    } catch (e) {
      const x = e as Error & { code?: string; upgradeUrl?: string };
      // plan limits read in the UI's language; the server message stays English for API clients
      setErr(x.code === "monitor_limit" ? t("You have reached your plan's active monitor limit. Pause a monitor or upgrade your plan.") : x.code === "interval_not_allowed" ? t("This check interval is not available on your plan.") : x.code === "regions_not_allowed" ? t("Your plan cannot check from that many regions.") : x.code === "unknown_region" ? t("One of the selected regions is not available.") : x.message);
      setUpgrade(x.code ? x.upgradeUrl : undefined);
      setBusy(false);
    }
  }
  return (
    <Modal onClose={onClose} busy={busy} backdropClose={false}>
      <form className="card mform" onSubmit={submit}>
        <div className="mhead">
          <h2 style={{ fontSize: 30 }}>{monitor ? t("Edit monitor") : t("New monitor")}</h2>
          <button type="button" className="icon-btn mclose" aria-label={t("Close")} title={t("Close")} onClick={onClose}>×</button>
        </div>
        <div className="mbody">
        <label className="fld">{t("Name")}<input className="in" required autoFocus value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={t("Production API")} /></label>
        <div className="fld">{t("Type")}
          <div className="type-grid">
            {([["http", "HTTP(S)", "Status code and keyword checks on a URL."], ["websocket", "WebSocket", "Handshake, with an optional message and reply check."], ["tcp", "TCP port", "Open a connection to host:port."], ["dns", "DNS", "Resolve a hostname."], ["domain", "Domain expiry", "Check the registry expiration date of an explicit registered domain."], ["certificate", "TLS certificate", "Check the TLS certificate a host presents: trust, hostname and expiry."], ["ping", "Ping (ICMP)", "Send one ICMP echo request and record the round-trip time."], ["browser", "Browser journey", "Steps in headless Chromium: open, fill, click, check text."], ["postgres", "PostgreSQL", "Checks that a PostgreSQL server answers."], ["mysql", "MySQL / MariaDB", "Checks that the server sends its handshake."], ["redis", "Redis", "Sends PING and expects PONG."], ["heartbeat", "Heartbeat (cron)", "Your job pings us on schedule."]] as const).map(([id, label, desc]) => (
              <button type="button" key={id} disabled={!!monitor && monitor.type !== id} className={`type-c ${f.type === id ? "on" : ""}`} onClick={() => { set("type", id); if (id === "domain") { set("intervalSec", 86400); set("failureThreshold", 1); } if (id === "certificate") set("intervalSec", 3600); if (!monitor && (f.target === "https://" || f.target === "wss://" || f.target === "")) set("target", id === "http" ? "https://" : id === "websocket" ? "wss://" : ""); }}>
                <b>{t(label)}</b><small>{t(desc)}</small>
              </button>
            ))}
          </div>
        </div>
        {(f.type === "domain" || f.type === "certificate") && <label className="fld">{t("Warn before expiry (days)")}
          <input className="in mono" type="number" min={1} max={365} value={f.domainExpiryWarnDays} onChange={(e) => set("domainExpiryWarnDays", Number(e.target.value))} />
          <span className="muted">{t(f.type === "domain" ? "Enter the registered domain, not a URL or subdomain. Missing registry dates are unknown, never healthy. Daily checks are recommended; intervals below one hour are raised." : "Enter a host or host:port (port 443 by default). Fails when the certificate is untrusted, does not match the host, or expires within this many days. Needs the self-hosted Node runtime; intervals are kept between one hour and one day.")}</span>
        </label>}
        {f.type === "browser" && <JourneyEditor steps={steps} setSteps={setSteps} timeoutMs={journeyTimeout} setTimeoutMs={setJourneyTimeout} screenshot={screenshot} setScreenshot={setScreenshot} secrets={secrets} setSecrets={setSecrets} />}
        {f.type === "browser" && <span className="muted">{t("Browser checks need the self-hosted server with browser checks enabled (BROWSER_CHECKS=enabled and Chromium) and do not run on Cloudflare Workers.")}</span>}
        {f.type !== "heartbeat" && f.type !== "browser" && (
          <label className="fld">{t(f.type === "http" || f.type === "websocket" ? "URL" : ["tcp", "postgres", "mysql", "redis"].includes(f.type) ? "Host:port" : f.type === "certificate" ? "Host or host:port" : f.type === "ping" ? "Hostname or IP address" : "Hostname")}
            <input className="in mono" required value={f.target} onChange={(e) => set("target", e.target.value)} placeholder={({ postgres: "db.example.com:5432", mysql: "db.example.com:3306", redis: "cache.example.com:6379", tcp: "example.com:443", certificate: "example.com", ping: "example.com", websocket: "wss://example.com/socket" } as Record<string, string>)[f.type] ?? ""} />
            {f.type === "ping" && <span className="muted">{t("A hostname or IP address, without scheme, port or path. Ping checks need the self-hosted server (Docker or Node) and do not run on Cloudflare Workers; the server must be allowed to send ICMP.")}</span>}
          </label>
        )}
        <div className="fld">{t("Check every")}
          <Segmented
            label={t("Check every")}
            value={f.intervalSec}
            onChange={(v) => set("intervalSec", v)}
            options={[
              // an interval set elsewhere (API, import) stays visible and selected
              ...(![60, 300, 900].includes(f.intervalSec) ? [{ value: f.intervalSec, label: `${f.intervalSec}s` }] : []),
              ...([[60, "1 minute"], [300, "5 minutes"], [900, "15 minutes"]] as const).map(([v, l]) => {
                const locked = f.type !== "heartbeat" && v < floor && v < (monitor?.intervalSec ?? Infinity);
                return { value: v as number, label: t(l), locked, title: locked ? t("Not available on your plan") : undefined };
              }),
            ]}
          />
        </div>
        {f.type !== "heartbeat" && (
          <div style={{ display: "grid", gridTemplateColumns: f.type === "http" ? "1fr 1fr" : "1fr", gap: 10 }}>
            {f.type === "http" && (
              <label className="fld">{t("Method")}
                <Select className="in mono" value={f.method} onChange={(v) => set("method", v)} options={["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((m) => ({ value: m, label: m }))} />
              </label>
            )}
            {f.type === "http" && (
              <label className="fld">{t("Expected status")}
                <Select className="in mono" value={f.expectedStatus} onChange={(v) => set("expectedStatus", v)} options={statusOptions(f.expectedStatus)} />
              </label>
            )}
            <label className="fld">{t("Failures before incident")}
              <Select className="in" value={f.failureThreshold} onChange={(v) => set("failureThreshold", v)} options={[1, 2, 3, 5, 10].map((n) => ({ value: n, label: String(n) }))} />
            </label>
          </div>
        )}
        {f.type === "http" && !["GET", "HEAD"].includes(f.method) && (
          <label className="fld">{t("Request body (optional)")}
            <textarea className="in mono" value={f.requestBody} onChange={(e) => set("requestBody", e.target.value)} rows={5} maxLength={16384} aria-invalid={bodyTooLarge} />
            <span className={bodyTooLarge ? "err" : "muted"}>{t("{n} / 16384 UTF-8 bytes").replace("{n}", String(bodyBytes))}</span>
            <span className="muted">{t("Up to 16 KiB of UTF-8 text. Set Content-Type in request headers. Bodies are masked for members and viewers. Use a safe test endpoint: this request runs repeatedly.")}</span>
          </label>
        )}
        <label className="fld">{t("Successes before recovery")}
          <Select className="in" value={f.recoveryThreshold} onChange={(v) => set("recoveryThreshold", v)} options={Array.from({ length: 10 }, (_, i) => ({ value: i + 1, label: String(i + 1) }))} />
          <span className="muted">{t("Consecutive successful checks or heartbeat pings before ending an outage. Each multi-region run counts once and every ping counts, even when several arrive together; slow responses may recover to degraded.")}</span>
        </label>
        {f.type === "http" && REDIRECTS.includes(f.expectedStatus) && (
          <label className="fld">{t("Redirect must lead to (optional)")}
            <input className="in mono" value={f.expectedLocation} onChange={(e) => set("expectedLocation", e.target.value)} placeholder="https://www.example.com/" />
            <span className="muted" style={{ fontSize: 12.5, fontWeight: 400 }}>{t("The redirect is not followed: its status and Location are checked. Leave empty to accept any destination.")}</span>
          </label>
        )}
        {f.type === "dns" && <>
          <label className="fld">{t("DNS record type")}
            <Select className="in" value={f.dnsRecordType} onChange={(v) => set("dnsRecordType", v)} options={(["A", "AAAA", "CNAME", "MX", "TXT", "NS"] as const).map((v) => ({ value: v, label: v }))} />
          </label>
          <label className="fld">{t("Expected DNS value (optional)")}
            <input className="in mono" value={f.dnsExpectedValue} onChange={(e) => set("dnsExpectedValue", e.target.value)} maxLength={2000} />
            <span className="muted">{t("Leave empty to accept any record of this type. TXT includes quotes; MX includes priority, e.g. 10 mail.example.com.")}</span>
          </label>
          <label className="fld">{t("DNS value match")}
            <Select className="in" value={f.dnsMatchMode} onChange={(v) => set("dnsMatchMode", v)} options={[{ value: "exact", label: t("Exact value") }, { value: "contains", label: t("Contains text") }]} />
          </label>
        </>}
        {f.type === "websocket" && (
          <label className="fld">{t("Message to send (optional)")}
            <input className="in mono" value={f.wsMessage} onChange={(e) => set("wsMessage", e.target.value)} placeholder='{"type":"ping"}' maxLength={2000} />
            <span className="muted" style={{ fontSize: 12.5, fontWeight: 400 }}>{t("Sent once the connection is open; a message must then come back. Leave empty to check the handshake only. Put credentials in headers, not here.")}</span>
          </label>
        )}
        {(f.type === "http" || f.type === "websocket") && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 130px", gap: 10 }}>
            <label className="fld">{t(f.type === "websocket" ? (f.wsMessage ? "Reply must contain (optional)" : "First message must contain (optional)") : "Response must contain (optional)")}
              <input className="in mono" value={f.keyword} onChange={(e) => set("keyword", e.target.value)} placeholder="OK" />
            </label>
            <label className="fld">{t("Mode")}
              <Select className="in" value={f.keywordMode as string} onChange={(v) => set("keywordMode", v as "contains" | "absent")} options={[{ value: "contains", label: t("must contain") }, { value: "absent", label: t("must not contain") }]} />
            </label>
          </div>
        )}
        {f.type === "http" && (
          <div className="fld">
            {t("JSON assertion (optional)")}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 130px", gap: 10, marginTop: 6 }}>
              <input className="in mono" value={f.jsonPath} onChange={(e) => set("jsonPath", e.target.value)} placeholder="data.items[0].state" maxLength={200} aria-label={t("JSON path")} />
              <Select className="in" value={f.jsonMatch as string} onChange={(v) => set("jsonMatch", v as "equals" | "contains" | "exists")} options={[{ value: "equals", label: t("equals") }, { value: "contains", label: t("contains") }, { value: "exists", label: t("exists") }]} />
            </div>
            {f.jsonMatch !== "exists" && (
              <input className="in mono" style={{ marginTop: 8 }} value={f.jsonExpected} onChange={(e) => set("jsonExpected", e.target.value)} placeholder="ok" maxLength={500} aria-label={t("Expected value")} />
            )}
            <span className="muted" style={{ fontSize: 12.5, fontWeight: 400 }}>{t("Checks one value of a JSON response, e.g. path status equals ok, or data.items[0].count equals 3. Use dot keys, [0] for array items and [\"key with space\"]. Numbers, true, false and null are compared as written. Leave the path empty to skip.")}</span>
          </div>
        )}
        {f.type === "http" && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <label className="fld">{t("Expected header name (optional)")}
                <input className="in mono" value={f.expectedHeaderName} onChange={(e) => set("expectedHeaderName", e.target.value)} placeholder="x-service-status" maxLength={100} />
              </label>
              <label className="fld">{t("Expected header value (optional)")}
                <input className="in mono" value={f.expectedHeaderValue} onChange={(e) => set("expectedHeaderValue", e.target.value)} placeholder="ok" maxLength={500} disabled={!f.expectedHeaderName.trim()} />
              </label>
            </div>
            <label className="fld">{t("Max redirects (optional, 0–10)")}
              <input className="in mono" type="number" min={0} max={10} value={f.maxRedirects} onChange={(e) => set("maxRedirects", e.target.value)} placeholder="5" />
            </label>
          </>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <label className="fld">{t("SLO target % (optional)")}
            <input className="in mono" type="number" step="0.001" min={50} max={99.999} value={f.sloTargetPct} onChange={(e) => set("sloTargetPct", e.target.value)} placeholder="99.9" />
          </label>
          <label className="fld">{t("SLO window")}
            <Select className="in" value={f.sloWindowDays} onChange={(v) => set("sloWindowDays", v)} options={[{ value: 7, label: t("7 days") }, { value: 30, label: t("30 days") }, { value: 90, label: t("90 days") }]} />
          </label>
        </div>
        {(f.type === "http" || f.type === "websocket") && (
          <div className="fld">
            {t(f.type === "websocket" ? "Handshake headers" : "Request headers")}
            {hdrs.map((r, i) => (
              <div key={i} style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <input className="in mono" style={{ flex: 1, minWidth: 0 }} value={r.k} placeholder="Authorization" aria-label={t("Header name")} onChange={(e) => setHdr(i, { k: e.target.value })} />
                <input className="in mono" style={{ flex: 2, minWidth: 0 }} value={r.v} placeholder="Bearer …" aria-label={t("Header value")} onChange={(e) => setHdr(i, { v: e.target.value })} />
                <button type="button" className="btn" onClick={() => setHdrs((h) => h.filter((_, j) => j !== i))}>{t("Remove")}</button>
              </div>
            ))}
            <div><button type="button" className="btn" style={{ marginTop: 8 }} onClick={() => setHdrs((h) => [...h, { k: "", v: "" }])}>{t("Add header")}</button></div>
          </div>
        )}
        {f.type !== "heartbeat" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label className="fld">{t("Slow above (ms)")}
              <input className="in mono" type="number" min={100} max={60000} value={f.slowThresholdMs} onChange={(e) => set("slowThresholdMs", Number(e.target.value) || 1500)} />
            </label>
            <label className="fld">{t("Alert when slow")}
              <Select className="in" value={f.slowAlertAfter} onChange={(v) => set("slowAlertAfter", v)} options={[{ value: 0, label: t("Never") }, ...[3, 5, 10].map((n) => ({ value: n, label: t("After {n} slow checks").replace("{n}", String(n)) }))]} />
            </label>
          </div>
        )}
        <label className="fld">{t("Tags")} <span className="faint">({t("comma separated")})</span>
          <input className="in" value={tagText} onChange={(e) => setTagText(e.target.value)} placeholder="production, api, eu" />
        </label>
        {f.type === "heartbeat" && (
          <label className="fld">{t("Grace period")}
            <Select className="in" value={f.graceSec} onChange={(v) => set("graceSec", v)} options={[{ value: 0, label: t("None") }, { value: 60, label: t("1 minute") }, { value: 300, label: t("5 minutes") }, { value: 900, label: t("15 minutes") }]} />
          </label>
        )}
        {others.length > 0 && (
          <label className="fld"><span>{t("Depends on")} <span className="info" tabIndex={0} role="img" aria-label={t("What is a dependency?")} data-tip={t("A dependency is another monitor this one relies on, such as a gateway or your network. While it is down, this monitor stays quiet instead of alerting you about the same outage twice.")} onClick={(e) => e.preventDefault()}>i</span></span>
            <Select className="in" value={f.dependsOnMonitorId ?? ""} onChange={(v) => set("dependsOnMonitorId", v || null)}
              options={[{ value: "", label: t("Nothing") }, ...others.map((o) => ({ value: o.id, label: o.name }))]} />
            <small className="faint">{t("While that monitor is down, this one opens no incidents and sends no alerts.")}</small>
          </label>
        )}
        {(policies.length > 0 || f.escalationPolicyId) && (
          <label className="fld">{t("Escalation policy")}
            <Select className="in" value={f.escalationPolicyId ?? ""} onChange={(v) => set("escalationPolicyId", v || null)}
              options={[{ value: "", label: t("The project's escalation levels") }, ...policies.map((p) => ({ value: p.id, label: p.name }))]} />
            <small className="faint">{t("While nobody acknowledges an incident of this monitor, the policy pages whoever is on call and its other steps. Manage policies on the On-call page.")}</small>
          </label>
        )}
        {channels.length > 0 && (
          <div className="fld">{t("Alert")} <span className="faint">({t("none selected = all channels")})</span>
            {channels.map((c) => {
              // a new monitor always gets the channels that are on for new monitors; remove one from the monitor afterwards
              const locked = !monitor && !!c.autoEnable && c.enabled;
              const on = locked || f.channelIds.includes(c.id);
              return (
                <button type="button" key={c.id} className="route tog" disabled={locked} onClick={() => set("channelIds", on ? f.channelIds.filter((x) => x !== c.id) : [...f.channelIds, c.id])}>
                  <div><b style={{ fontWeight: 500 }}>{c.name}</b><small>{c.type}{locked ? ` · ${t("on for new monitors")}` : ""}</small></div>
                  <span className={`tg ${on ? "on" : ""}`} />
                </button>
              );
            })}
          </div>
        )}
        {PROBED.includes(f.type) && places.length > 1 && f.regions.length > 1 && (
          <label className="fld">{t("Go down when")}
            <Select className="in" value={Math.min(f.minRegionsFailing, f.regions.length)} onChange={(v) => set("minRegionsFailing", v)}
              options={[{ value: 0, label: t("Most regions fail") }, ...Array.from({ length: f.regions.length }, (_, i) => ({ value: i + 1, label: t(i === 0 ? "Any region fails" : "{n} regions fail").replace("{n}", String(i + 1)) }))]} />
            <small className="faint">{t("Fewer failing regions are recorded but do not open an incident.")}</small>
            <small className="faint">{t("When the other regions cannot be reached, a single failing region is confirmed from this deployment before an incident opens.")}</small>
          </label>
        )}
        {PROBED.includes(f.type) && places.length > 1 && (
          <div className="fld region-fld">{t("Check from")} {Number.isFinite(maxRegions) && <span className="faint">({t("up to {n}").replace("{n}", String(maxRegions))})</span>}
            {/* collapsed to what is selected; the full list only opens on request */}
            <button type="button" className="region-sum" aria-expanded={regionsOpen} onClick={() => setRegionsOpen((o) => !o)}>
              <span className="names">{choices.filter((p) => f.regions.includes(p.id)).map((p) => p.name).join(", ") || t("Auto")}</span>
              <span className="faint">{regionsOpen ? t("Done") : t("Change")}</span>
            </button>
            {regionsOpen && (
              <>
                <div className="region-grid">
                  {choices.map((p) => {
                    const on = f.regions.includes(p.id);
                    const full = regionLocked(f.regions, p.id, maxRegions);
                    const disabledRegion = p.enabled === false && !on;
                    return (
                      <button type="button" key={p.id} className={`region-opt ${on ? "on" : ""}`} aria-pressed={on} disabled={full && !on || disabledRegion}
                        title={full && !on ? t("Your plan cannot check from that many regions.") : disabledRegion ? t("This probe was deactivated by an operator.") : p.id === "auto" ? t("Auto is this deployment's own location") : known.has(p.id) ? undefined : t("No longer available")}
                        onClick={() => set("regions", toggleRegion(f.regions, p.id, maxRegions))}>
                        <span className="region-opt-mark">{on ? "✓" : ""}</span>{p.name}{disabledRegion ? ` · ${t("Deactivated")}` : ""}
                      </button>
                    );
                  })}
                </div>
                <small className="faint">{t("Auto is this deployment's own location")}</small>
              </>
            )}
          </div>
        )}
        </div>
        <div className="mfoot">
          {err && <p className="err">{err}{upgrade && <> <a href={upgrade}>{t("Upgrade")}</a></>}</p>}
          <div className="mact">
            <div className="est"><b>≈ {Math.round((30 * 86400) / Math.max(1, f.intervalSec) * (PROBED.includes(f.type) ? Math.max(1, new Set(f.regions).size) : 1)).toLocaleString()} {t("checks / month")}</b>{PROBED.includes(f.type) && new Set(f.regions).size > 1 && <small> · {t("each region counts as a check")}</small>}</div>
            <div className="mbtns">
              <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
              <button className="btn primary" disabled={busy || bodyTooLarge}>{busy ? t(monitor ? "Saving…" : "Creating…") : monitor ? t("Save") : t("Create monitor")}</button>
            </div>
          </div>
        </div>
      </form>
    </Modal>
  );
}
