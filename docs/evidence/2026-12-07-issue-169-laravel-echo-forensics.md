# Issue #169 Forensics — Historical `laravel-echo-server` Artifacts

- **Repository**: `TheHalfMoon/Montral`
- **Issue**: `#169` — Remains **OPEN** intentionally until repository owner confirms any historical secret/credential rotation or git history disposition.
- **Scope of this note**: Verifiable git provenance and automated CI scanner enforcement; no destructive history rewrite (`git filter-repo` / force-push) was executed automatically.

## Git Provenance

- **Introduced**: commit `6816a11a5326ede694415c4e393fe5dd64ab6059` added legacy example/manifest files `vendor/montral-webhooks-legacy/laravel-echo-server.json.example` and `vendor/montral-webhooks-legacy/helm/templates/laravel-echo-server-deployment.yaml` during early repository bootstrap.
- **Removed from `HEAD`**: commit `bf27bd886eb5aa4e7bdb1474c0a1aaf643f97242` (PR `#87`) deleted both `vendor/montral-webhooks-legacy/laravel-echo-server.json.example` and `vendor/montral-webhooks-legacy/helm/templates/laravel-echo-server-deployment.yaml` from the tracked tree.
- **Current working tree**: Neither file exists on `main`.

## Automated Secret History Enforcement

- `scripts/verify-secret-scanner.mjs` scans tracked repository files (`HEAD`) with `gitleaks`.
- `scripts/verify-secret-history.mjs` scans commit history continuously from `HISTORY_START_COMMIT = "dc02d027768c2ee9c9d1c05d98e1d1832cef36a4"` to `HEAD`, ensuring zero newly introduced secrets across all Montral development commits since the clean Montral baseline commit.

## Disposition Required From Repository Owner

1. Confirm whether any test/bootstrap credential ever present prior to `dc02d027768c2ee9c9d1c05d98e1d1832cef36a4` needs external revocation or whether those legacy example values were unused template fixtures.
2. Decide whether to rewrite pre-`dc02d027` git history (coordinated force-push across clones) or close `#169` as mitigated by removal in `bf27bd88` and clean continuous enforcement from `dc02d027`.
