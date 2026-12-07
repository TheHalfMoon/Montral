# Wave 6 — UI/UX & Accessibility Browser Review (2026-12-07)

## 1. Execution Scope & Disclosure

- **Built-in webview status**: The built-in `webview_browser` subagent timed out on `about:blank` during this environment run.
- **Independent browser execution**: Audited the full built `@montral/web` (`DEPLOY_TARGET=node`) + `@montral/api` (`build:node`) Node SSR bundle running locally at `http://127.0.0.1:18787` against disposable PostgreSQL 17.7 (`montral_test_ui`, dropped after inspection) using headless Microsoft Edge via `playwright-core`.

## 2. Routes & Viewports Audited (16 States)

| State | Route | Viewport | Horizontal Overflow (`px`) | Unlabeled Inputs | Unnamed Buttons |
| --- | --- | --- | --- | --- | --- |
| `landing-desktop-light` | `/` | `1440x900` | `0` | `0` | `0` |
| `landing-desktop-dark` | `/` | `1440x900` | `0` | `0` | `0` |
| `landing-mobile` | `/` | `390x844` | `0` | `0` | `0` |
| `docs-api` | `/docs/api` | `1440x900` | `0` | `0` | `0` |
| `app-dashboard-empty` | `/app` | `1440x900` | `0` | `0` | `0` |
| `monitors-populated` | `/app` | `1440x900` | `0` | `0` | `0` |
| `monitors-mobile` | `/app` | `390x844` | `0` | `0` | `0` |
| `monitor-detail` | `/app/monitors/:id` | `1440x900` | `0` | `0` | `0` |
| `incidents` | `/app/incidents` | `1440x900` | `0` | `0` | `0` |
| `alerting` | `/app/alerting` | `1440x900` | `0` | `0` | `0` |
| `status-pages-admin` | `/app/status-pages` | `1440x900` | `0` | `0` | `0` |
| `settings-desktop` | `/app/settings` | `1440x900` | `0` | `0` | `0` |
| `settings-bottom` | `/app/settings` | `1440x900` | `0` | `0` | `0` |
| `settings-mobile` | `/app/settings` | `390x844` | `0` | `0` | `0` |
| `public-status-desktop` | `/status/:slug` | `1440x900` | `0` | `0` | `0` |
| `public-status-mobile` | `/status/:slug` | `390x844` | `0` | `0` | `0` |

Additional functional assertions during the browser session:
- `GET /api/openapi.json` returned HTTP `200`.
- `Download workspace export` button on `/app/settings` triggered a browser download of `3,210` bytes.
- Zero uncaught `pageerror` events across all 16 transitions. Unauthenticated requests on public/signup pages (`GET /api/me` -> `401`, `GET /api/public/status/montral` -> `404`) reflect expected sessionless/unseeded public-slug probes rather than application `5xx` failures.

## 3. UI & Accessibility Fixes Applied

1. **Balanced 3x2 metric card grid on Monitor Detail (`apps/web/src/components/MonitorDetail.tsx`, `apps/web/src/styles/global.css`)**:
   - The 6 summary cards (`Uptime 24h`, `Uptime 7d`, `Avg latency`, `p50`, `p95`, `p99`) previously used the 4-column `.kp` class, causing `p95` and `p99` to wrap into an asymmetric 2-card bottom row on desktop.
   - Added `.kp.kp-3` (`repeat(3,minmax(0,1fr))` on desktop, preserving `repeat(2,minmax(0,1fr))` inside `@media (max-width:1024px)`) and applied it to the 6-card container. Re-verification screenshot confirmed symmetric `3x2` desktop alignment.
2. **Accessible input labels in Monitors dashboard (`apps/web/src/components/Monitors.tsx`)**:
   - Initial `/app` DOM audit flagged `inputsWithoutLabel: 1` due to the hidden JSON import input (`#mon-import`).
   - Added `aria-label={t("Import monitors JSON")}` on `#mon-import` and `aria-label={t("Search monitors")}` on `#mon-search`, reducing `inputsWithoutLabel` to `0` across every audited view.
