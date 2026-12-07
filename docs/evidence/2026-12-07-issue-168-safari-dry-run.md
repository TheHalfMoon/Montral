# Issue #168 Evidence — Safari Landing Harness Dry-Run

- **Repository**: `TheHalfMoon/Montral`
- **Issue**: `#168` — Remains **OPEN** intentionally until native Safari WebDriver qualification (`python3 scripts/qualify-native-safari-landing.py --run`) executes on a real macOS host with Safari/safaridriver.
- **What this verifies**: Cross-platform harness correctness (`scripts/qualify-native-safari-landing.py --dry-run`) and unit tests (`scripts/test_qualify_native_safari_landing.py`) executed on `win32`.

## Verified Commands & Outputs (`win32`, base commit `6e0fa390ecf70d4b3c4b359a5c4a24a539419662`)

1. `python -m unittest scripts/test_qualify_native_safari_landing.py` -> **Ran 3 tests in 2.692s, OK**
   - `--dry-run` passes 4/4 localized landing routes (`/`, `/es`, `/ja`, `/zh-Hans`) against `apps/web/public`
   - `--dry-run` fails (exit code 1) when landing fixtures are missing or malformed
   - `--run` refuses non-darwin hosts cleanly (exit code 2)
2. `python scripts/qualify-native-safari-landing.py --dry-run` -> **DRY_RUN_SAFARI_HARNESS_SUMMARY=4/4 PASS** (exit code 0):
   - `/` (`index.html`): `lang="en"`, `title="Montral — Open-source monitoring, incidents and status pages"`, `has_h1=true`, `has_theme=true`
   - `/es` (`es.html`): `lang="es"`, `title="Montral — Monitorización, incidentes y páginas de estado de código abierto"`, `has_h1=true`, `has_theme=true`
   - `/ja` (`ja.html`): `lang="ja"`, `title="Montral — オープンソースの監視・インシデント対応・ステータスページ"`, `has_h1=true`, `has_theme=true`
   - `/zh-Hans` (`zh-Hans.html`): `lang="zh-CN"`, `title="Montral — 开源监控、事件响应与状态页"`, `has_h1=true`, `has_theme=true`

**Scope boundary**: `--dry-run` sets `"dry_run": true` and `"browser": "none (harness dry-run only; native macOS Safari not executed)"`. It does **not** substitute for real macOS Safari WebDriver rendering verification (`#168`).
