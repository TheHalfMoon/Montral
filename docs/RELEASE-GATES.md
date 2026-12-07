# Montral release gates

**Latest verified exact-main qualification (2026-12-07, Waves 0–5, plus Wave 6 `PR #260` merged):** `main@e4ad6eeb0ce89cc873734e54164e037353fd6806` (following `PR #254`, `PR #255`, `PR #256` [`main@6e0fa390ecf70d4b3c4b359a5c4a24a539419662`], `PR #257` [`main@e566f8309c6669c41318f37f46510bd29d3b7aca`], `PR #258` [`main@0668ce4281b37ec4239a4f2554fdc9d90eaa2c03`], `PR #259` [`main@f45554a226c7cf7dda1d2d0b74254538a302a002`], and `PR #260` [`main@e4ad6eeb0ce89cc873734e54164e037353fd6806`]); all 12/12 required exact-SHA push workflows succeeded and `scripts/verify-main-workflows.py` returned `PASS` for `f45554a2`, `0668ce42`, `e566f830`, `6e0fa390`, `fa52387`, `f32e425`, `dd22806`, `2352f0d`, and `1b8eec1` (with `e4ad6eeb` exact-main push workflows running alongside this candidate). Wave 7 (`v0.1.0` candidate packaging, license audit, CycloneDX 1.5 SBOM, SHA-256 checksums, self-host templates, and local PG 17.7 end-to-end journey) is qualified in [2026-12-07 v0.1.0 qualification evidence](evidence/2026-12-07-v010-qualification-journey.md). This is integrated CI and local qualification, not security clearance or release approval. Community publication remains **HOLD**; Cloud and BYOC remain **NO-GO**; GitHub issues `#169`, `#168`, and `#158` remain **OPEN**, and GitHub `main` branch protection/rulesets (`rulesets=0` / `HTTP 404`) remain unconfigured.

**Security alert snapshot (2026-12-07):** at `main@2352f0d3209501cd1de52aba9295cb26eb76b31f` (with clean local source/history rechecks on `fa52387`), read-only GitHub APIs returned zero open CodeQL, Dependabot, and secret-scanning alert records (`pnpm audit --prod` 0 known vulnerabilities; `pnpm audit` 0 known vulnerabilities; `terraform-provider-montral` `go vet`/`go test` PASS; `verify-secret-scanner` `22/22` unexpected=0 stale=0; `verify-secret-history` `350` post-baseline commits unexpected=0 stale=0). Repository metadata reports Dependabot security updates, secret scanning, and push protection enabled; non-provider secret-pattern scanning and validity checks remain disabled, and GitHub rulesets (`0`) / classic branch protection on `main` (`HTTP 404`) remain unconfigured as an owner governance gap (no repository settings were modified). The 65 historical Gitleaks matches and unverified archived vendor example (`laravel-echo-server.json.example`) remain open under issue [#169](https://github.com/TheHalfMoon/Montral/issues/169). Issues `#169`, `#168`, and `#158` remain open. See [2026-12-07 security, vulnerability, and governance qualification](evidence/2026-12-07-security-governance-qualification.md) and [2026-11-22 security alert recheck](evidence/2026-11-22-security-alert-status-recheck.md). Community publication HOLD; Cloud/BYOC NO-GO; no owner `GREEN LIGHT MONTRAL`.

## Latest exact-main workflow record — PR #252 merge (`main@fa52387`)

The following 12 GitHub Actions `push` runs all reported success for exact commit `fa52387aa147278eb6af288078de707873d13f76` (managed probe operator lifecycle UI & docs parity, `PR #252`); `scripts/verify-main-workflows.py` returned `PASS: 12 exact-main push workflows successful`:

| Workflow | Run ID |
|---|---:|
| Montral app CI | [47748184703](https://github.com/TheHalfMoon/Montral/actions/runs/47748184703) |
| Montral load qualification | [47748185138](https://github.com/TheHalfMoon/Montral/actions/runs/47748185138) |
| Montral macOS PostgreSQL 18 qualification | [47748184445](https://github.com/TheHalfMoon/Montral/actions/runs/47748184445) |
| Montral Docker Compose qualification | [47748184573](https://github.com/TheHalfMoon/Montral/actions/runs/47748184573) |
| Montral failover qualification | [47748184579](https://github.com/TheHalfMoon/Montral/actions/runs/47748184579) |
| Montral upgrade, rollback and disaster recovery | [47748184562](https://github.com/TheHalfMoon/Montral/actions/runs/47748184562) |
| Montral cross-browser and accessibility | [47748184419](https://github.com/TheHalfMoon/Montral/actions/runs/47748184419) |
| Montral browser checks | [47748184585](https://github.com/TheHalfMoon/Montral/actions/runs/47748184585) |
| Montral Terraform provider | [47748184720](https://github.com/TheHalfMoon/Montral/actions/runs/47748184720) |
| Montral CodeQL code scanning | [47748184493](https://github.com/TheHalfMoon/Montral/actions/runs/47748184493) |
| Montral source integrity | [47748184463](https://github.com/TheHalfMoon/Montral/actions/runs/47748184463) |
| Windows Docker prerequisite safety | [47748184439](https://github.com/TheHalfMoon/Montral/actions/runs/47748184439) |

## Exact-main workflow record — PR #251 merge (`main@f32e425`)

The following 12 GitHub Actions `push` runs all reported success for exact commit `f32e425bc1e1dd59d61039830532b9dab9708cba` (security, dependency, and governance qualification, `PR #251`); `scripts/verify-main-workflows.py` returned `PASS: 12 exact-main push workflows successful`:

| Workflow | Run ID |
|---|---:|
| Montral app CI | [47744480105](https://github.com/TheHalfMoon/Montral/actions/runs/47744480105) |
| Montral load qualification | [47744480046](https://github.com/TheHalfMoon/Montral/actions/runs/47744480046) |
| Montral macOS PostgreSQL 18 qualification | [47744480103](https://github.com/TheHalfMoon/Montral/actions/runs/47744480103) |
| Montral Docker Compose qualification | [47744479980](https://github.com/TheHalfMoon/Montral/actions/runs/47744479980) |
| Montral failover qualification | [47744480023](https://github.com/TheHalfMoon/Montral/actions/runs/47744480023) |
| Montral upgrade, rollback and disaster recovery | [47744480331](https://github.com/TheHalfMoon/Montral/actions/runs/47744480331) |
| Montral cross-browser and accessibility | [47744479984](https://github.com/TheHalfMoon/Montral/actions/runs/47744479984) |
| Montral browser checks | [47744480061](https://github.com/TheHalfMoon/Montral/actions/runs/47744480061) |
| Montral Terraform provider | [47744479941](https://github.com/TheHalfMoon/Montral/actions/runs/47744479941) |
| Montral CodeQL code scanning | [47744480053](https://github.com/TheHalfMoon/Montral/actions/runs/47744480053) |
| Montral source integrity | [47744480081](https://github.com/TheHalfMoon/Montral/actions/runs/47744480081) |
| Windows Docker prerequisite safety | [47744480002](https://github.com/TheHalfMoon/Montral/actions/runs/47744480002) |

## Exact-main workflow record — PR #250 merge (`main@dd22806`)

The following 12 GitHub Actions `push` runs all reported success for exact commit `dd22806da62409151d499278c15b0d9fe482ddc9` (managed probe credential lifecycle v2 and outbox revocation sync, `PR #250`); `scripts/verify-main-workflows.py` returned `PASS: 12 exact-main push workflows successful`:

| Workflow | Run ID |
|---|---:|
| Montral app CI | [47739839253](https://github.com/TheHalfMoon/Montral/actions/runs/47739839253) |
| Montral load qualification | [47739839237](https://github.com/TheHalfMoon/Montral/actions/runs/47739839237) |
| Montral macOS PostgreSQL 18 qualification | [47739839243](https://github.com/TheHalfMoon/Montral/actions/runs/47739839243) |
| Montral Docker Compose qualification | [47739839332](https://github.com/TheHalfMoon/Montral/actions/runs/47739839332) |
| Montral failover qualification | [47739839222](https://github.com/TheHalfMoon/Montral/actions/runs/47739839222) |
| Montral upgrade, rollback and disaster recovery | [47739839248](https://github.com/TheHalfMoon/Montral/actions/runs/47739839248) |
| Montral cross-browser and accessibility | [47739839302](https://github.com/TheHalfMoon/Montral/actions/runs/47739839302) |
| Montral browser checks | [47739839301](https://github.com/TheHalfMoon/Montral/actions/runs/47739839301) |
| Montral Terraform provider | [47739839287](https://github.com/TheHalfMoon/Montral/actions/runs/47739839287) |
| Montral CodeQL code scanning | [47739839255](https://github.com/TheHalfMoon/Montral/actions/runs/47739839255) |
| Montral source integrity | [47739839281](https://github.com/TheHalfMoon/Montral/actions/runs/47739839281) |
| Windows Docker prerequisite safety | [47739839292](https://github.com/TheHalfMoon/Montral/actions/runs/47739839292) |

## Exact-main workflow record — PR #238 merge (`main@2352f0d`)

The following 12 GitHub Actions `push` runs all reported success for exact commit `2352f0d3209501cd1de52aba9295cb26eb76b31f`; `scripts/verify-main-workflows.py` returned `PASS: 12 exact-main push workflows successful`:

| Workflow | Run ID |
|---|---:|
| Montral app CI | [47729767411](https://github.com/TheHalfMoon/Montral/actions/runs/47729767411) |
| Montral load qualification | [47729767204](https://github.com/TheHalfMoon/Montral/actions/runs/47729767204) |
| Montral macOS PostgreSQL 18 qualification | [47729767708](https://github.com/TheHalfMoon/Montral/actions/runs/47729767708) |
| Montral Docker Compose qualification | [47729767196](https://github.com/TheHalfMoon/Montral/actions/runs/47729767196) |
| Montral failover qualification | [47729767237](https://github.com/TheHalfMoon/Montral/actions/runs/47729767237) |
| Montral upgrade, rollback and disaster recovery | [47729767271](https://github.com/TheHalfMoon/Montral/actions/runs/47729767271) |
| Montral cross-browser and accessibility | [47729767480](https://github.com/TheHalfMoon/Montral/actions/runs/47729767480) |
| Montral browser checks | [47729767246](https://github.com/TheHalfMoon/Montral/actions/runs/47729767246) |
| Montral Terraform provider | [47729767343](https://github.com/TheHalfMoon/Montral/actions/runs/47729767343) |
| Montral CodeQL code scanning | [47729767686](https://github.com/TheHalfMoon/Montral/actions/runs/47729767686) |
| Montral source integrity | [47729767639](https://github.com/TheHalfMoon/Montral/actions/runs/47729767639) |
| Windows Docker prerequisite safety | [47729767248](https://github.com/TheHalfMoon/Montral/actions/runs/47729767248) |

## Exact-main workflow record — PR #249 merge (`main@1b8eec1`)

The following 12 GitHub Actions `push` runs all reported success for exact commit `1b8eec165c3f715fd45ee37ec07ddd2053e1952c` (transactional workspace suspension fencing, `PR #249`); `scripts/verify-main-workflows.py` returned `PASS: 12 exact-main push workflows successful`:

| Workflow | Run ID |
|---|---:|
| Montral app CI | [47724408370](https://github.com/TheHalfMoon/Montral/actions/runs/47724408370) |
| Montral load qualification | [47724408406](https://github.com/TheHalfMoon/Montral/actions/runs/47724408406) |
| Montral macOS PostgreSQL 18 qualification | [47724408299](https://github.com/TheHalfMoon/Montral/actions/runs/47724408299) |
| Montral Docker Compose qualification | [47724408322](https://github.com/TheHalfMoon/Montral/actions/runs/47724408322) |
| Montral failover qualification | [47724408523](https://github.com/TheHalfMoon/Montral/actions/runs/47724408523) |
| Montral upgrade, rollback and disaster recovery | [47724408314](https://github.com/TheHalfMoon/Montral/actions/runs/47724408314) |
| Montral cross-browser and accessibility | [47724408325](https://github.com/TheHalfMoon/Montral/actions/runs/47724408325) |
| Montral browser checks | [47724408357](https://github.com/TheHalfMoon/Montral/actions/runs/47724408357) |
| Montral Terraform provider | [47724408337](https://github.com/TheHalfMoon/Montral/actions/runs/47724408337) |
| Montral CodeQL code scanning | [47724408404](https://github.com/TheHalfMoon/Montral/actions/runs/47724408404) |
| Montral source integrity | [47724408463](https://github.com/TheHalfMoon/Montral/actions/runs/47724408463) |
| Windows Docker prerequisite safety | [47724408326](https://github.com/TheHalfMoon/Montral/actions/runs/47724408326) |

## Previous exact-main workflow record — 2026-11-26 (`main@8838845`)

The following 12 GitHub Actions `push` runs all reported success for the same exact commit `8838845ba93474784984b121bc1cf25ffff91e8a`; the repository verifier returned `PASS: 12 exact-main push workflows successful`.

| Workflow | Run ID |
|---|---:|
| Montral app CI | [45824110423](https://github.com/TheHalfMoon/Montral/actions/runs/45824110423) |
| Montral load qualification | [45824110413](https://github.com/TheHalfMoon/Montral/actions/runs/45824110413) |
| Montral macOS PostgreSQL 18 qualification | [45824110807](https://github.com/TheHalfMoon/Montral/actions/runs/45824110807) |
| Montral Docker Compose qualification | [45824110522](https://github.com/TheHalfMoon/Montral/actions/runs/45824110522) |
| Montral failover qualification | [45824110635](https://github.com/TheHalfMoon/Montral/actions/runs/45824110635) |
| Montral upgrade, rollback and disaster recovery | [45824110316](https://github.com/TheHalfMoon/Montral/actions/runs/45824110316) |
| Montral cross-browser and accessibility | [45824110533](https://github.com/TheHalfMoon/Montral/actions/runs/45824110533) |
| Montral browser checks | [45824110321](https://github.com/TheHalfMoon/Montral/actions/runs/45824110321) |
| Montral Terraform provider | [45824110323](https://github.com/TheHalfMoon/Montral/actions/runs/45824110323) |
| Montral CodeQL code scanning | [45824110449](https://github.com/TheHalfMoon/Montral/actions/runs/45824110449) |
| Montral source integrity | [45824110690](https://github.com/TheHalfMoon/Montral/actions/runs/45824110690) |
| Windows Docker prerequisite safety | [45824110336](https://github.com/TheHalfMoon/Montral/actions/runs/45824110336) |

PR #213 (`8838845`) rejects duplicate top-level probe region IDs in `PROBE_REGIONS` before JavaScript's `JSON.parse` can silently retain the last endpoint. This qualification establishes successful integrated CI on the merged main SHA only; it does not establish independent security clearance, real probe deployment, publication readiness, or release approval.

## Exact-main workflow record before PR #213 — 2026-11-26

The following 12 GitHub Actions `push` runs all reported success for the same exact commit `66fe23a42afa5bea88669a36a5027d7d199979a8`; the repository verifier returned `PASS: 12 exact-main push workflows successful`.

| Workflow | Run ID |
|---|---:|
| Montral app CI | [45816254852](https://github.com/TheHalfMoon/Montral/actions/runs/45816254852) |
| Montral load qualification | [45816255076](https://github.com/TheHalfMoon/Montral/actions/runs/45816255076) |
| Montral macOS PostgreSQL 18 qualification | [45816254767](https://github.com/TheHalfMoon/Montral/actions/runs/45816254767) |
| Montral Docker Compose qualification | [45816255296](https://github.com/TheHalfMoon/Montral/actions/runs/45816255296) |
| Montral failover qualification | [45816254865](https://github.com/TheHalfMoon/Montral/actions/runs/45816254865) |
| Montral upgrade, rollback and disaster recovery | [45816254745](https://github.com/TheHalfMoon/Montral/actions/runs/45816254745) |
| Montral cross-browser and accessibility | [45816254686](https://github.com/TheHalfMoon/Montral/actions/runs/45816254686) |
| Montral browser checks | [45816255047](https://github.com/TheHalfMoon/Montral/actions/runs/45816255047) |
| Montral Terraform provider | [45816255004](https://github.com/TheHalfMoon/Montral/actions/runs/45816255004) |
| Montral CodeQL code scanning | [45816254711](https://github.com/TheHalfMoon/Montral/actions/runs/45816254711) |
| Montral source integrity | [45816254789](https://github.com/TheHalfMoon/Montral/actions/runs/45816254789) |
| Windows Docker prerequisite safety | [45816254662](https://github.com/TheHalfMoon/Montral/actions/runs/45816254662) |

## Previous product-code exact-main workflow record — 2026-11-22

The following 12 GitHub Actions `push` runs all reported success for the same exact commit `5e9860a063d3e04c3dc1fe963bd0dbf979f11b90`; the repository verifier returned `PASS: 12 exact-main push workflows successful`.

| Workflow | Run ID |
|---|---:|
| Montral app CI | [45062764107](https://github.com/TheHalfMoon/Montral/actions/runs/45062764107) |
| Montral load qualification | [45062764193](https://github.com/TheHalfMoon/Montral/actions/runs/45062764193) |
| Montral macOS PostgreSQL 18 qualification | [45062764026](https://github.com/TheHalfMoon/Montral/actions/runs/45062764026) |
| Montral Docker Compose qualification | [45062764048](https://github.com/TheHalfMoon/Montral/actions/runs/45062764048) |
| Montral failover qualification | [45062764204](https://github.com/TheHalfMoon/Montral/actions/runs/45062764204) |
| Montral upgrade, rollback and disaster recovery | [45062764167](https://github.com/TheHalfMoon/Montral/actions/runs/45062764167) |
| Montral cross-browser and accessibility | [45062764112](https://github.com/TheHalfMoon/Montral/actions/runs/45062764112) |
| Montral browser checks | [45062764129](https://github.com/TheHalfMoon/Montral/actions/runs/45062764129) |
| Montral Terraform provider | [45062764050](https://github.com/TheHalfMoon/Montral/actions/runs/45062764050) |
| Montral CodeQL code scanning | [45062764169](https://github.com/TheHalfMoon/Montral/actions/runs/45062764169) |
| Montral source integrity | [45062764099](https://github.com/TheHalfMoon/Montral/actions/runs/45062764099) |
| Windows Docker prerequisite safety | [45062764203](https://github.com/TheHalfMoon/Montral/actions/runs/45062764203) |

## Previous exact-main workflow record — PR #201 merge — 2026-11-22

The following earlier 12 GitHub Actions `push` runs qualified `6b19bdf661caad4fa3b21de23ae9239c4e9ad078`; that historical record remains available here for PR #201.

| Workflow | Run ID |
|---|---:|
| Montral app CI | [45049268434](https://github.com/TheHalfMoon/Montral/actions/runs/45049268434) |
| Montral load qualification | [45049268524](https://github.com/TheHalfMoon/Montral/actions/runs/45049268524) |
| Montral macOS PostgreSQL 18 qualification | [45049268347](https://github.com/TheHalfMoon/Montral/actions/runs/45049268347) |
| Montral Docker Compose qualification | [45049268632](https://github.com/TheHalfMoon/Montral/actions/runs/45049268632) |
| Montral failover qualification | [45049268557](https://github.com/TheHalfMoon/Montral/actions/runs/45049268557) |
| Montral upgrade, rollback and disaster recovery | [45049268341](https://github.com/TheHalfMoon/Montral/actions/runs/45049268341) |
| Montral cross-browser and accessibility | [45049268399](https://github.com/TheHalfMoon/Montral/actions/runs/45049268399) |
| Montral browser checks | [45049268342](https://github.com/TheHalfMoon/Montral/actions/runs/45049268342) |
| Montral Terraform provider | [45049268486](https://github.com/TheHalfMoon/Montral/actions/runs/45049268486) |
| Montral CodeQL code scanning | [45049268355](https://github.com/TheHalfMoon/Montral/actions/runs/45049268355) |
| Montral source integrity | [45049268534](https://github.com/TheHalfMoon/Montral/actions/runs/45049268534) |
| Windows Docker prerequisite safety | [45049268407](https://github.com/TheHalfMoon/Montral/actions/runs/45049268407) |

**Verified baseline qualification (`99556c862c7a68c3fd5b957023eae0d8ebd9a1a7`):** all 12/12 required `push` workflows succeeded on this SHA. These exact-SHA records were fetched from GitHub and passed the repository's fail-closed `scripts/verify-main-workflows.py`. See the [security qualification evidence](evidence/2026-11-21-security-qualification-update.md).

| Exact-main push workflow | GitHub Actions run | Result on this SHA |
|---|---|---|
| Montral load qualification | [44925891646](https://github.com/TheHalfMoon/Montral/actions/runs/44925891646) | SUCCESS |
| Montral macOS PostgreSQL 18 qualification | [44925891632](https://github.com/TheHalfMoon/Montral/actions/runs/44925891632) | SUCCESS |
| Montral app CI | [44925891607](https://github.com/TheHalfMoon/Montral/actions/runs/44925891607) | SUCCESS |
| Montral upgrade, rollback and disaster recovery | [44925891608](https://github.com/TheHalfMoon/Montral/actions/runs/44925891608) | SUCCESS |
| Montral Docker Compose qualification | [44925891801](https://github.com/TheHalfMoon/Montral/actions/runs/44925891801) | SUCCESS |
| Montral source integrity | [44925891624](https://github.com/TheHalfMoon/Montral/actions/runs/44925891624) | SUCCESS |
| Windows Docker prerequisite safety | [44925891716](https://github.com/TheHalfMoon/Montral/actions/runs/44925891716) | SUCCESS |
| Montral browser checks | [44925891692](https://github.com/TheHalfMoon/Montral/actions/runs/44925891692) | SUCCESS |
| Montral Terraform provider | [44925891734](https://github.com/TheHalfMoon/Montral/actions/runs/44925891734) | SUCCESS |
| Montral CodeQL code scanning | [44925891754](https://github.com/TheHalfMoon/Montral/actions/runs/44925891754) | SUCCESS |
| Montral failover qualification | [44925891827](https://github.com/TheHalfMoon/Montral/actions/runs/44925891827) | SUCCESS |
| Montral cross-browser and accessibility | [44925891689](https://github.com/TheHalfMoon/Montral/actions/runs/44925891689) | SUCCESS |

The 12 run records above were collected with `gh run list --commit 99556c862c7a68c3fd5b957023eae0d8ebd9a1a7 --event push`. They are integration evidence, not a security clearance or authorization to publish, deploy, tag, or release. The prior 98239 qualification is historical; its evidence remains in [the 2026-11-21 completion checkpoint](evidence/2026-11-21-completion-checkpoint.md).

**Historical integrated-main qualification (2026-11-15):** `main@2bbbca8f1efa87fd3f408037170f3f10b5338009` includes #149, the web-first/PWA stack (#129–#135, #152), secretless phone management (#151), and scoped dependency security updates (#153). All **11/11 GitHub Actions push workflows completed successfully on this exact main SHA**. This is integrated CI qualification, **not** authorization to publish, deploy, tag or release. It does not establish independent penetration testing, physical Safari/VoiceOver coverage, real-provider readiness or a complete dependency audit. Community stays HOLD; Cloud and Enterprise BYOC stay NO-GO.

| Exact-main push workflow | GitHub Actions run | Result |
|---|---|---|
| Montral source integrity | [43729744337](https://github.com/TheHalfMoon/Montral/actions/runs/43729744337) | SUCCESS |
| Windows Docker prerequisite safety | [43729744253](https://github.com/TheHalfMoon/Montral/actions/runs/43729744253) | SUCCESS (preflight only, not physical Windows Docker QA) |
| Montral browser checks | [43729744252](https://github.com/TheHalfMoon/Montral/actions/runs/43729744252) | SUCCESS |
| Montral Terraform provider | [43729744260](https://github.com/TheHalfMoon/Montral/actions/runs/43729744260) | SUCCESS |
| Montral upgrade, rollback and disaster recovery | [43729744384](https://github.com/TheHalfMoon/Montral/actions/runs/43729744384) | SUCCESS |
| Montral cross-browser and accessibility | [43729744421](https://github.com/TheHalfMoon/Montral/actions/runs/43729744421) | SUCCESS (hosted browsers, not physical VoiceOver) |
| Montral failover qualification | [43729744305](https://github.com/TheHalfMoon/Montral/actions/runs/43729744305) | SUCCESS |
| Montral Docker Compose qualification | [43729744438](https://github.com/TheHalfMoon/Montral/actions/runs/43729744438) | SUCCESS |
| Montral app CI | [43729744474](https://github.com/TheHalfMoon/Montral/actions/runs/43729744474) | SUCCESS |
| Montral macOS PostgreSQL 18 qualification | [43729744282](https://github.com/TheHalfMoon/Montral/actions/runs/43729744282) | SUCCESS |
| Montral load qualification | [43729744446](https://github.com/TheHalfMoon/Montral/actions/runs/43729744446) | SUCCESS |

All 11 results were checked with `gh run list --commit 2bbbca8f1efa87fd3f408037170f3f10b5338009`, filtered to exact-SHA `push` runs. The prior qualification at `d49e2cf` is retained below as historical evidence.

**Previously verified integrated-main qualification (historical):** `main@d49e2cf0919f1f411bacc64e57c3340d6f63c16d` passed 11/11 exact-SHA integrated push workflows for the earlier upload-budget, project-cache, authority, login-return, measurement revision, status-access and deletion-protection changes (#136, #137, #140–#145). That evidence remains a historical baseline, not qualification for subsequent changes. Hosted CI and first-party reviews are not an independent security audit or physical-device qualification.

Publication of any kind (tag, GitHub release, Docker image, npm package, Terraform provider, deployment) requires the
owner's explicit `GREEN LIGHT MONTRAL`. This file has three parts: the **historical self-hosted candidate gates**,
verified at the named historical revisions (§A), the **SaaS release gates per delivery model** — Community, Montral Cloud
and Enterprise BYOC (§S), and the **historical production/SaaS gate log** below, kept for traceability (§B).

**Historical note:** `main@b624cfe` included #113–#116 (each 16/16 exact-head PR checks green). That earlier revision's push qualification is superseded by the current integrated-main evidence above. All tables below retain **historical** release-gate evidence; in particular `3fbc6e6` is not the current release candidate. Community still needs the owner's explicit `GREEN LIGHT MONTRAL`; Cloud and Enterprise BYOC remain NO-GO pending external security, provider, legal and production readiness gates.

## A. Historical self-hosted Docker release candidate — mandatory gates at `b01e28e` (2026-11-11)

**Historical candidate revision:** `3fbc6e6` superseded `b01e28e` as the previously qualified Community candidate; it is no longer current `main`. All ten workflows succeeded at `3fbc6e6` (§S.1), re-running every CI gate below (G1–G11, G14) on that exact commit; the table keeps the `b01e28e` evidence for traceability. G12–G13 at `3fbc6e6`: §S.1 review table and S7. G15 is unchanged (physical Safari, public landing at `dc02d02`).

Every CI gate below passed on GitHub Actions at `b01e28e` (`main` after #73). Run ids are links on
`https://github.com/TheHalfMoon/Montral/actions/runs/<id>`.

| # | Gate | Status | Evidence at `b01e28e` |
|---|---|---|---|
| G1 | Typecheck, unit and real-PostgreSQL E2E on PostgreSQL 17 and the shipped 18.6-alpine image | PASS | app CI 42950068476: API 1,427 passed / 23 skipped per leg (21 browser-check integration + 2 browser e2e tests that need Chromium, run required in G6), probe 22/22, web 129/129 |
| G2 | macOS ARM64 qualification (PostgreSQL 18) | PASS | 42950068343: same counts; restore drill, crash recovery, Chromium journey |
| G3 | Backup and full restore with content verification; no silent truncation | PASS | 42950068476: RESTORE_DRILL_PASS 62 tables + catalog negative control; 42950068346: transfer integrity tests 11/11, truncated dump refused |
| G4 | Upgrade from the previous candidate (`17f55c1`), rollback, disaster recovery | PASS | 42950068346: every seeded entity kept; exact rollback restore; the old build fails safely against the upgraded schema; RTO 2.2 s on the synthetic dataset |
| G5 | Docker image and compose: health, persistence, container recreation, PostgreSQL major-downgrade refusal | PASS | 42950068358: DOCKER_COMPOSE_PASS |
| G6 | Browser-monitoring isolation (separate hardened runner, egress policy), incl. script steps | PASS | 42950068702: 122/122, BROWSER_RUNNER_PASS |
| G7 | Cross-browser and WCAG 2.1 AA (Chromium, Firefox, WebKit, Pixel 7, iPhone 14; light and dark) | PASS | 42950068348: 55/55, 0 axe violations |
| G8 | Sustained load, backpressure, pool exhaustion | PASS at `b01e28e`; **failed again on main at `cc037bb`** (scheduler bug, ledger row 41): re-qualify after its fix | 42950068456: 4,000 monitors at 4,000 checks/min, 64,419 results == target requests, drained in 133 s, no 5xx, RSS within 850 MB (heap limit as shipped); passed 3/3 runs on #73's head before merge |
| G9 | Network partition and primary promotion (PostgreSQL 17 and 18.6-alpine) | PASS | 42950068372: FAILOVER_PASS on both |
| G10 | Terraform provider acceptance (unpublished) | PASS | 42950068326: 22 TestAcc passed, 0 skipped, 0 failed |
| G11 | Vendored source integrity | PASS | 42950068583 |
| G12 | Review of every merged change, all findings fixed or recorded | PASS, with a recorded process gap | `docs/FINAL-REPORT.md` §2 (agent reviews in the engineering sessions, mostly not posted to GitHub). The former gaps (#47/#48 fixes not re-reviewed, #53 security review) were closed by re-reviews on 2026-11-10 (ledger 33); accepted lows in ledger 26–41. Two GitHub review comments (#63, #67) were missed before merge and fixed by #71 and #70; the agent re-reviews are session records, not GitHub reviews |
| G13 | No open critical, high or medium security finding | **BLOCKED: unable to establish this gate**. #183 triage is complete (11 fixes, 14 evidence-backed false-positive dismissals), but the archived vendor-example pattern under #169 remains unverified; the fresh source-only scan is bounded and not a line-by-line/runtime assessment, and no independent external security assessment or penetration test is claimed. This does not establish that a high-severity vulnerability exists. | [Current security qualification evidence](evidence/2026-11-21-security-qualification-update.md); [CodeQL triage evidence](evidence/2026-11-21-codeql-alert-triage.md) |
| G14 | Several replicas behind a load balancer (one host) | PASS | 42950068358: REPLICAS_PASS (one session, client attribution, webhooks once, rolling restart 0 failures, no run executed by both replicas, one incident) |
| G15 | Native Safari on physical Apple hardware — public landing | PASS (scoped) | #62: Safari 26.6.2 / macOS 26.6.2, real WebDriver session, 8/8 at `dc02d02`; the signed-in app is not covered (see below) |

**Unverified platform combinations (not gates for this candidate, stated so they are not assumed):** native Safari for
the signed-in app, VoiceOver, and physical iOS Safari (ledger 36); Windows Docker Desktop / WSL 2 (installed on the
development machine but not running; preflight blocked on low system-drive space, ledger 30); ARM64 Linux hosts for the Docker image; PostgreSQL
versions other than 17 and 18.6; replicas on different hosts and rolling upgrades; real external SMTP/APNs delivery;
SAML (not implemented, ledger 37).

## S. SaaS release gates per delivery model — `main` at `3fbc6e6` (2026-11-11)

Three delivery models share one codebase:

- **Community**: self-hosted, free, no quotas (metering off; no plan, quota or upgrade UI).
- **Montral Cloud**: multi-tenant SaaS with metering and billing. Billing exists **only in sandbox (test) mode**; no
  live payment provider is connected.
- **Enterprise BYOC**: the customer runs Montral in its own infrastructure from the reference overlay
  (`docker-compose.byoc.yml`, `docs/BYOC.md`).

Commercial terms (prices, plan allowances, contract terms) live in private operator configuration and are not part of
the repository. The plan catalog format is public (`docs/PLAN-CATALOG.md`, synthetic examples only); its values are not.

**How to read the table.** **GO** means the gate has evidence at or before `3fbc6e6` for the scope stated in the cell
(a merged PR, a CI run, or an evidence document). **NO-GO** means the evidence is missing or incomplete. **N/A** means
the gate does not apply to that model. A model can ship only when every applicable gate is GO **and** the owner has said
`GREEN LIGHT MONTRAL` (S15). No gate below authorizes a tag, release, image, package or deployment.

### S.1 Requalification of `main` at `3fbc6e6`

All ten workflows ran on the exact merge commit of #83
(`3fbc6e6989f5b2cac30ceb59c2e173ed9203a15b`, push to `main`). Run ids are links on
`https://github.com/TheHalfMoon/Montral/actions/runs/<id>`.

| Workflow | Run | Result | What it covers for §S |
|---|---|---|---|
| Montral app CI (PostgreSQL 17 and 18.6-alpine) | 43010585281 | **success**: API + real-PostgreSQL e2e 1,540 passed / 23 skipped per leg, probe 22/22, web 171/171; RESTORE_DRILL_PASS 65 tables on both legs | API unit + real-PostgreSQL e2e incl. `operator.e2e`, `montral-metering.e2e`, `montral-billing.e2e`, `probe-regions.e2e`; restore drill |
| Montral macOS PostgreSQL 18 qualification | 43010585268 | **success**: 1,540 passed / 23 skipped, 22/22, 171/171 | Same suites on macOS ARM64 |
| Montral browser checks | 43010585116 | **success**: both jobs, BROWSER_RUNNER_PASS | Isolated browser-runner; browser-seconds metering paths |
| Montral cross-browser and accessibility | 43010585084 | **success**: 60 passed | `cloud-usage.spec.ts` (checklist, usage banner, quota refusal, suspended notice) on 5 projects with axe |
| Montral Terraform provider | 43010585068 | **success** | Provider acceptance (unpublished) |
| Montral upgrade, rollback and disaster recovery | 43010585124 | **success**: RTO 2.1 s on the synthetic dataset | Upgrade from `17f55c1` through the new billing/metering/probe migrations, rollback, DR |
| Montral load qualification | 43010585062 | **success**: LOAD_QUALIFICATION_PASS, 4,000 monitors at 4,001.4 checks/min, 63,044 results == target requests, drained in 132 s, no 5xx | 4,000-monitor load on one node (scheduler claim fix #74) |
| Montral Docker Compose qualification | 43010585390 | **success**: DOCKER_COMPOSE_PASS, REPLICAS_PASS (every restart covered), BYOC_PASS | Compose, replicas with the per-restart coverage gate (#80), **`byoc` no-egress job** (#79) |
| Montral failover qualification | 43010585122 | **success**: PostgreSQL 17 and 18.6-alpine | Partition and primary promotion on PostgreSQL 17 and 18.6 |
| Montral source integrity | 43010585138 | **success** | Vendored source hashes |

**Result: 10 of 10 workflows succeeded at `3fbc6e6`; no workflow failed.** The `byoc` job's recorder watches **the server process only**. It allows the customer database, loopback and the failing test monitor's own configured target. It recorded 19 attempts: 7 connects to the customer database, 11 DNS lookups (3 of them for the monitor's target), and 1 connect to the monitor's target (19 − 7 − 11; the job prints no separate count for it); 0 elsewhere. Its negative control with the default `SELFCHECK_URLS` showed the recorder catches the self-check targets. **Not covered:** the served HTML loads Google Fonts in the end user's browser (reported by the job, not blocked; there is no setting to disable it), child processes of the server (for example `/bin/ping`) are outside the recorder, and so is the browser-runner, which is a separate container (off in the BYOC run).

Each PR listed in §S.2 also passed every check on its own exact head before it merged (`gh pr checks`: every one of the 14–15
checks passing for each of #74–#84). Every PR #74–#84 had an **independent agent review (not posted on GitHub); medium-or-above findings fixed before merge; accepted lows are tracked in the ledger** (for example #80's
row 72). These
reviews were run read-only by the programme's coordinator; none is a GitHub review. Owner review comments posted on
GitHub (#77, #78, #80, #82) are listed where they apply.

| PR | Independent agent review (not posted on GitHub); medium-or-above findings fixed before merge; accepted lows are tracked in the ledger |
|---|---|
| #74 | A half-interval margin equalled the tick for 60 s monitors and could skip runs; changed to a fixed 15 s margin (PR body) |
| #75 | High: billing plan ids when billing is ready, fixed; incident alert emails restored to fail-open; status-page branding fallback, cause logging, frozen plans and fixed messages also fixed |
| #76 | Several rounds. High: second-factor bypass via GitHub/SSO sign-in, fixed with `operator_mfa_session`. Medium: Better Auth endpoints and cascade delete, fixed with a before-hook gate and `ON DELETE RESTRICT`. Decoy-field workspace-selection bypasses in body and query, fixed to fail closed |
| #77 | High: an unmapped variant kept paid limits; high: function lists in migration checks; medium: rolling-restart safety via new function names. All fixed (PR body "Review fixes") |
| #78 | The separate SSO JIT first-login slug retry finding was resolved in #88 (bf0c9ee) with real Drizzle error tests and all PR checks green. Windows Docker and live SaaS gates remain separate. |
| #79 | Medium: the egress capture covered start-up only; fixed with a scheduler tick and a self-check negative control. Verification review: nothing at medium or above |
| #80 | Owner review on GitHub (traffic must be proven during each restart, with a negative control) addressed in 57dda7c; independent review of 57dda7c: nothing at medium or above, one low fixed, remaining lows in ledger row 72 |
| #81 | Medium: redefining the shared spend function broke rolling upgrades; fixed with `montral_spend_usage_v2`. Re-review: nothing at medium or above |
| #82 | Four review findings fixed (plan-unreadable skips silent, drained spot check charged, OPERATOR.md overclaim, health writes); owner review on GitHub (operator write-route negative tests) addressed in 69669d1, which also fixed a malformed-body drain |
| #83 | M1–M3 (checklist and banner layout shift, e2e clicks) and lows fixed; re-review lows fixed |
| #84 | Nothing at medium or above; two test lows fixed |

### S.2 Gate table

| # | Gate | Community | Cloud | BYOC | Evidence |
|---|---|---|---|---|---|
| S1 | Tenant isolation and operator controls | **GO**: tenant isolation e2e suites as in §A G1; operator plane off unless `MONTRAL_OPERATOR_USER_IDS` is set | **GO (engineering)**: operator plane is session + second factor only, API keys/agents refused; transactional server-side workspace suspension fencing across API keys (`auth-suspension-race`), monitors, projects, SSO connection/domain writes, channels, status pages, webhooks, alert queues, heartbeats, Better Auth endpoints, and public pages; operator probe enrollment/activation/revocation/drain controls with negative tests. Cross-cutting `15/15` (`200/200`) security/SSRF/SSO/suspension-race suite verified on PostgreSQL 17.7 | **GO**: overlay pins `MONTRAL_OPERATOR_USER_IDS` empty; vendor access none by default | #76, #82 (commit `69669d1`), #238, #242–#250, #252; `docs/OPERATOR.md`, `docs/BYOC.md` §7, [2026-12-07 security qualification](evidence/2026-12-07-security-governance-qualification.md) |
| S2 | Metering correctness and fail-closed behaviour | **N/A**: unmetered; tests assert self-hosted counts and refuses nothing | **GO (engineering)**: operator catalog, fail-closed on catalog/ledger errors, webhook-event and browser-second meters through `montral_spend_usage_v2`, concurrency e2e, run-time plan region cap. Documented bounded gaps: at most one event / one journey timeout lost on a process kill, no later reconciliation; webhook replay and inbox count not metered (ledger 56) | **N/A**: metering off in the reference overlay | #75, #81, #82; `docs/PLAN-CATALOG.md`; app CI 43010585281 (`montral-metering.e2e`, `montral-billing.e2e`) |
| S3 | Billing lifecycle | **N/A**: billing off | **NO-GO**: lifecycle (create, upgrade/downgrade, payment failed with grace, recovered, refunded, expired, reconciliation hook) is qualified **in sandbox only** against synthetic signed events. No live provider is connected; provider behaviours assumed in #77 (invoice statuses, clock comparability, plan-change reporting, event order) are unverified; no reconciliation job; chargebacks not handled; `past_due_since` not backfilled (ledger 61) | **N/A**: no in-product billing | #77, `docs/BILLING-SANDBOX.md`; app CI 43010585281 (`montral-billing.e2e`) |
| S4 | Onboarding and usage UX | **GO**: checklist derived from real data; no banner, meters or plan nav on self-hosted (asserted first by the spec) | **GO (engineering)**: usage banner, meter states, quota refusal messages, suspended notice; WCAG 2.1 AA scans. Metered and suspended states are **synthetic API responses** (`page.route`), not a metered server; first load per tab can still show banners late (ledger 59) | **GO**: same UI as Community | #83, #84, `docs/CUSTOMER-ONBOARDING.md`; cross-browser 43010585084 |
| S5 | Multi-region | **Not qualified**: one local region by default; optional managed probes and edge probes exist (`MANAGED_PROBE_ACTIVATION_ENABLED` opt-in) but have only been qualified with simulated/local probes (not a Community release gate) | **NO-GO**: scheduler-local confirmation when quorum is degraded, run-time region cap, probe health/drain, and per-region usage ledger/refunds are tested with simulated probes. Managed probe credential lifecycle v2 (`PR #238`, `PR #250`, `PR #252`) implements PostgreSQL enrollment/activation with `<= 15m` rotation overlap, outbox revocation sync, SQLite `schema_version = 2` probe persistence, opt-in signed protocol v2 routing, operator UI controls, and cross-browser E2E coverage. No live production probe fleet is deployed and no real cross-region qualification has occurred | **N/A**: probes off in the reference run | #82, #93, #192, #193, #196, #238, #250, #252; `docs/EDGE-PROBE.md`, `docs/OPERATOR.md`, `docs/evidence/2026-11-27-probe-credential-lifecycle-design.md`, `docs/evidence/2026-11-22-persistent-region-usage.md`, `docs/evidence/2026-11-26-metered-region-usage-ui.md` |
| S6 | BYOC reference and no-egress | N/A | N/A | **GO (reference)**: on an `--internal` Docker network with a separate customer PostgreSQL, the shipped overlay migrates, serves sign-up, monitors, webhooks and audit export, survives recreation; a recorder in the **server process only** fails the job on any connection other than the database, loopback and the failing test monitor's own target: 19 attempts = 7 database connects, 11 DNS lookups, 1 connect to the monitor's target, 0 elsewhere (`BYOC_PASS`). Not covered: Google Fonts loaded by the end user's browser (no setting to disable it, ledger 73); child processes of the server (for example `/bin/ping`); the browser-runner, a separate container (off in this run). Documented only: browser-runner, browser-side requests, replicas/browser overlays, managed PostgreSQL, SMTP, SSO, GitHub sign-in, APNs, probes, DNS/domain monitors | #79, `docs/BYOC.md` §§6, 10; Docker 43010585390 (`byoc` job) |
| S7 | Security review and penetration test | **NO-GO**: #183 CodeQL triage and `2026-12-07` security/dependency/governance audit (`PR #251`) are complete (0 open alerts, `pnpm audit` 0); #169 archived vendor example, unconfigured `main` branch rulesets/protection, and independent external security assessment remain open | **NO-GO**: no third-party penetration test of the multi-tenant service; #169 historical secret-pattern verification and owner branch-protection governance remain open | **NO-GO**: no third-party penetration test or customer-facing security assessment; #169 and owner branch-protection governance remain open | [CodeQL triage evidence](evidence/2026-11-21-codeql-alert-triage.md); [2026-12-07 security qualification](evidence/2026-12-07-security-governance-qualification.md) |
| S8 | DR, backup and restore | **GO**: restore drill with catalog negative control; upgrade from `17f55c1`, exact rollback, DR into a new database | **NO-GO**: no managed PITR, no hosted or cross-region DR drill | **GO (reference procedure)**: same procedure on the customer's PostgreSQL; managed database services not qualified | §A G3–G4; `docs/evidence/2026-11-10-upgrade-rollback-dr.md`; upgrade 43010585124, app CI 43010585281 |
| S9 | Load and capacity | **GO**: one node, 4,000 monitors at 4,000 checks/min, no lost or duplicated checks | **NO-GO**: no multi-node or multi-region capacity qualification; no capacity plan | **GO (single-node reference)**: customer sizes its own hosts | §A G8, #74; `docs/evidence/2026-11-09-load-backpressure.md`; load 43010585062 |
| S10 | Legal terms and privacy | **N/A**: the self-hoster operates its instance; source licences preserved (§A G11) | **NO-GO**: bundled `/terms` and `/privacy` not legally reviewed; no verified DPA, sub-processor register or operational retention policy | **NO-GO**: no customer contract or DPA template | Preliminary code-derived [data-processing inventory](legal/DATA-PROCESSING-INVENTORY.md) is a counsel/owner review input only; actual providers, deployment practices and legal terms remain unverified |
| S11 | Payment provider and merchant account | N/A | **NO-GO**: no merchant account, no live provider credentials | **N/A**: no in-product payment | No evidence |
| S12 | Production hosting and regions | **N/A**: self-hoster's infrastructure | **NO-GO**: no hosting provider, no paid infrastructure authorization, no production regions | **N/A**: customer's infrastructure | No evidence |
| S13 | Email deliverability | **N/A**: operator-supplied SMTP; only loopback SMTP qualified | **NO-GO**: no email provider, no domain authentication or deliverability test | **N/A**: customer-supplied SMTP (off in the reference run) | §B (loopback SMTP); no external evidence |
| S14 | Support and incident response | **N/A**: no support commitment | **NO-GO**: no support desk, on-call rota for the service, service status page or incident runbook | **NO-GO**: support-access procedure documented (`docs/BYOC.md`), no support organisation or response commitment | No evidence beyond `docs/BYOC.md` |
| S15 | Owner approval (`GREEN LIGHT MONTRAL`) | **NO-GO**: not given | **NO-GO**: not given | **NO-GO**: not given | — |

### S.3 Outcome per delivery model

| Model | Decision | Reason |
|---|---|---|
| **Community** | **HOLD / NOT GO-ELIGIBLE** | Engineering, product, security-guard, and cross-platform CI gates (through `PR #238`, `#242–#252`) pass on integrated `main`, but `#169` archived vendor-example operational/rotation verification, `#168` physical Mac Safari automation, unconfigured GitHub branch rulesets/protection, an independent external security assessment, and owner `GREEN LIGHT MONTRAL` (S15) remain open. |
| **Montral Cloud** | **NO-GO** | S3, S5, S7–S15 are NO-GO. The engineering slices (S1, S2, S4, managed probe lifecycle v2 + UI) are qualified in CI and test/sandbox suites, without live payment/email/APNs providers, deployed multi-region probe fleet, legal approval (`#158`), external pentest, or S15 `GREEN LIGHT MONTRAL`. |
| **Enterprise BYOC** | **NO-GO — reference qualified, not commercially released** | S6 reference and no-egress qualification passes; S7, S10 (`#158` customer contract/DPA), S14 (support organisation), and S15 (`GREEN LIGHT MONTRAL`) are NO-GO. |

### S.4 External blockers (cannot be closed in engineering)

1. **Merchant account and payment provider credentials** (live mode) — Cloud S3, S11.
2. **Hosting provider and paid infrastructure authorization**, including production regions and deployed probes — Cloud
   S5, S8, S9, S12.
3. **Legal terms and privacy**: review of `/terms` and `/privacy`, DPA, sub-processors, retention — Cloud S10, BYOC S10.
4. **External penetration test** — Cloud S7, BYOC S7.
5. **Email provider** with an authenticated sending domain — Cloud S13.
6. **Owner commercial decisions pending** — Cloud S3/S11 and the commercial release of BYOC (no values are recorded
   in this repository).
7. **Support and incident-response organisation** — Cloud S14, BYOC S14.
8. **`GREEN LIGHT MONTRAL`** — all models, S15.

## B. Historical production and SaaS gate log

The items below were written for a hosted service. Open items remain **open** and are reasons the public SaaS is NO-GO.
The repository is public with the owner's approval; that is not release authorization.


## Completed and locally verified
- [x] Montral-only application source verified; duplicate historical source trees removed; Montral license retained.
- [x] Montral active brand, source packages and unified auth/API/MCP runtime
- [x] Montral inboxes, one-time token, event inspector, manager-only sensitive body reads; `private, no-store` and `nosniff` for all authenticated inbox routes
- [x] Real PostgreSQL webhook sessions, tenant isolation, token refusal, upload cap and cascade deletion E2E
- [x] PostgreSQL concurrent inbox limit **10/16** verified over five runs after replacing flawed CTE snapshot locking
- [x] Status-page subscriber email confirmation and unsubscribe token URLs (including redirects and one-click requests) set no-store, no-referrer, nosniff, noindex; real Node smoke and unit tests cover token privacy
- [x] Public bearer-token webhook receiver, owner-only views and all refusal paths (201/202/200/404/413/422/429) consistently set no-store, no-referrer, nosniff and noindex; unit and real PostgreSQL E2E tests pass
- [x] Atomic webhook event insertion and 7-day/250-event pruning under a per-inbox row lock; 275 concurrent PostgreSQL inserts, invalid token and receiver-deletion race passed
- [x] Node/Worker scheduled 7-day event cleanup implemented; direct PostgreSQL idle prune tested
- [x] Scheduler-failure-isolated maintenance for Node and Worker, including seven-day-old sandbox checkout intent cleanup and independent retry tests; 699 local tests passed
- [x] API **574**, web **122**, probe **20** tests and monorepo TypeScript/Astro typechecks passed locally
- [x] API + self-hosted Node web + optional Cloudflare Edge worker build locally
- [x] Node HTTP smoke passed with PostgreSQL: health, config, MCP discovery and HTML UI
- [x] No-provider email fallback cannot expose verification/password reset bearer tokens, message body, recipient or subject to logs; required alert/subscriber/report email now fails closed rather than falsely recording `sent` (dedicated real PostgreSQL 502/failed-ledger E2E, real Chromium log guard)
- [x] Production Node/Nodemailer actual SMTP protocol to loopback sink: verified account/channel, channel test mail, cron-driven auto-incident down alert, heartbeat recovery alert, exactly one persisted resolved incident; no external mail
- [x] Real PostgreSQL auto-incident and synthetic email alert lifecycle: heartbeat 2 missed checks → one down incident/email; no duplicate incident on repeat miss; 2 valid pings → one resolved incident/recovery email; alert ledger confirms both; **no external SMTP**
- [x] Real headless Chromium journey: signup, **monitor creation/detail/pause/resume**, **manual incident declare/acknowledge/internal update/resolve**, authenticated webhook create/ingest/event viewer, one-time receiver secret, disabled checkout and anonymous read denials
- [x] Disposable local PostgreSQL 17 backup+restore drill: 42 tables, 122 synthetic organizations and 5 transactional functions restored; source preserved
- [x] GitHub Actions workflow configured with PostgreSQL service and smoke step (runner itself unqualified)
- [x] Real Chromium signup/monitor/incident/webhook/disabled-checkout journey added to CI workflow using an isolated, automatically deleted `montral_test_browser_ci` database; host-runner execution remains unqualified

## Unresolved production blockers
- [x] Exact supported Node v24.22.1 + pnpm 10.0.0 Mac qualification: 716 local API/probe/web tests, Node/web/edge builds, Chromium, local SMTP, 638 source hashes and PostgreSQL backup/restore of 128 synthetic organizations; hosted CI still separately blocked
- [x] Scoped accessibility smoke: keyboard skip links, auth/dashboard main/navigation landmarks and live `aria-current` synchronization verified across monitor, incident and webhook navigation in Chromium (NOT a full WCAG audit)
- [x] **Hosted Docker bridge retention safety:** local-only destructive PostgreSQL content-retention rehearsal tests now assert fail-closed rejection and unchanged snapshots when the server's actual socket address is non-loopback, while keeping real DELETE/concurrency tests on local 127.0.0.1; GitHub runner's initial API failures were due to this stricter server-side safety gate. CI completion on the corrected revision is tracked separately. [Evidence](evidence/2026-11-01-hosted-retention-bridge-failclosed.md).
- [x] **Hosted backup client/version correctness:** diagnosed CI run 41294148320 failing before custom-archive creation (runner `pg_dump` 16.15 vs PostgreSQL service 17.11). Added official signed APT installation of `postgresql-client-17` before the unchanged full-content restore drill; downstream CI verification remains open until a full hosted green run. [Evidence](evidence/2026-11-01-hosted-postgres-client-major-parity.md).
- [x] **Active source branding guard shell fix:** hosted CI ran all actual API, build, PostgreSQL 17 backup/restore, browser and SMTP steps PASS, but a `grep | head` check reported a false positive with zero matches. Switched to a dedicated scanner that distinguishes grep exit 0 (leak), 1 (clean) and 2 (error), with synthetic positive and negative tests. Actual all-green CI on the new commit is separately required. [Evidence](evidence/2026-11-01-hosted-brand-scan-tristate.md).
- [x] **GitHub Actions runner and complete app pipeline qualified on prior exact revision `26ba37e`:** [app CI](https://github.com/TheHalfMoon/Montral/actions/runs/41298805510) and [source integrity](https://github.com/TheHalfMoon/Montral/actions/runs/41298805528) both PASS with hosted PostgreSQL/backup restore/Chromium/SMTP. Earlier account billing annotation on run 41206285444 is historical; do not use it as the current CI status. **Every new commit must pass its own hosted CI** before this qualification applies to that revision; no paid changes or deployment authorized.
- [x] Account recovery reset page no-referrer meta, hydrated URL cleanup, and missing-link fallback verified in real Chromium on synthetic input; actual SMTP recovery link remains externally unqualified
- [x] Real local Node SMTP delivers exactly one synthetic account recovery email; separate PostgreSQL tests verify reset token single-use, old/new password authentication, session invalidation, security notice uniqueness and unknown-account non-enumeration (no external SMTP qualification)
- [x] **Local malformed OAuth grant-cookie resilience:** directly tested `grantCookie` `%ZZ`/invalid UTF-8 RED→GREEN; invalid client-provided cookie no longer throws `URIError` during picker selection, while legitimate PKCE-bound workspace grants remain unchanged and mismatched challenge refuses. Full external OAuth/browser certification remains OPEN. [Evidence](evidence/2026-11-01-oauth-grant-cookie-uri-decoding.md).
- [ ] Complete browser E2E matrix (account recovery, real-world external outage/notification and externally hosted SMTP deliverability, privileged/non-manager events, cross-browser and accessibility); Chromium manual incident lifecycle, monitor, webhook and billing-disabled smoke PASSED
- [x] Dedicated real PostgreSQL API key/OAuth read/write/MCP webhook grants tested, including cross-project refusals
- [x] Local workerd Edge Worker + real scheduler signed regional protocol E2E (5 tests) with mocked outbound fetch; strict host/port/header denial tested
- [x] Locally requalified Lark explicit-success acknowledgement, including malformed-body and secret-error regressions, as part of full 861/861 Mac tests. [Lark evidence](evidence/2026-10-31-strict-lark-webhook-ack.md)
- [x] Locally requalified Telegram JSON `ok: true` delivery acknowledgement and ten synthetic regressions, including provider-error privacy, as part of full 861/861 Mac tests. [Evidence](evidence/2026-10-31-telegram-acknowledgement-qualification.md)
- [x] **Redirect cancellation hang guard (private PR #2 merged, hosted RED→GREEN PASS):** manual HTTP redirect handling no longer awaits uncooperative body-stream cancellation; best-effort cleanup cannot block the next hop's SSRF/address validation. Pre-fix hosted CI reproduced exactly one failure (`blocked-by-cancel`), other 787 API tests passed; fixed exact-head hosted CI passed 788/788 API plus Probe 20/20, Web 124/124, DB backup/restore, browser and SMTP and source integrity, then merged privately as `f752d83`. Real hostile transport/load remains OPEN. [Evidence](evidence/2026-11-02-redirect-cancellation-deadlock.md).
- [x] **Outbound notification cancellation stall, private PR #3 merged after hosted RED→GREEN:** webhook/helper and ntfy response-body cleanup no longer awaits nonsettling cancellation after HTTP status; four synthetic success/failure checks added. Pre-fix hosted CI confirmed **4/4 new cases failed** (`blocked-by-cancel`), corrected exact-head CI passed **792/792 API** and all app/source gates, merged privately as `54b933b`. Real external provider, replay, load and operability remain OPEN. [Evidence](evidence/2026-11-02-alert-http-body-cancellation.md).
- [x] **Telegram/Lark acknowledgement body-read deadline (private PR #4 merged; hosted RED→GREEN verified):** separate bounded body-read AbortSignal prevents malicious stalled HTTP 200 bodies from leaving alerts unclassified; two synthetic tests require fail-closed behavior without true provider acknowledgement. Pre-fix exact-head hosted CI confirmed **2 stalled-read failures** against 792 passing API tests; fixed exact-head CI passed **794/794 API**, app and source integrity SUCCESS, merged privately as `7c5cc59`. No real providers tested. [Evidence](evidence/2026-11-02-alert-ack-body-deadline.md).
- [ ] Real Cloudflare probe deployment, DNS/egress controls and cross-region checks (still unqualified)
- [x] Local per-delivery retry isolation: a history-read or delivery-status-write failure no longer aborts later claimed retries, sensitive exceptions are suppressed, and the failed claim remains for timed sweep rather than immediate duplicate resend. Two synthetic cases and **866/866 Mac suite** PASS; hosted retry recovery still unqualified. [Evidence](evidence/2026-10-31-per-delivery-retry-failure-isolation.md)
- [x] Local incident fanout resilience: channel lookup/queue failure no longer mutes confirmed status-page subscribers; a channel claim or disabled-channel audit error does not block healthy channels. No unsafe immediate resend on ambiguous queue acceptance; five synthetic tests and Mac **871/871** local suite PASS. Hosted end-to-end delivery unqualified. [Evidence](evidence/2026-10-31-initial-alert-fanout-isolation.md)
- [x] **Self-hosted Node local queue finite reservation guard (PR #1 merged; exact-head CI PASS):** a strict 512-message cap covers pending timers, ready and running work. `sendBatch` rejects entire oversized/invalid chunks before accepting any claim, allowing the existing `releaseClaims` safety path to retry unsent monitors. Five focused synthetic regressions PASSED in hosted exact-PR-head CI; merged privately as `a265e61`. Real external-load testing remains unqualified. Not a durable multi-replica queue. [Evidence](evidence/2026-11-02-node-local-check-queue-backpressure.md).
- [x] **Node SIGTERM queue-drain defense in depth:** stop accepting checks, cancel and release never-started queued claims by original tokens, bounded wait for running handlers before DB close; focused synthetic regressions. Does NOT replace durable queueing or hosted crash/failover qualification. [Evidence](evidence/2026-11-07-node-graceful-queue-shutdown.md).
- [x] **Node active tick and HTTP shutdown coordination:** prevent new scheduler ticks after SIGTERM, await the admitted tick and HTTP listener close before DB pool teardown, preserve bounded nonzero shutdown. Synthetic unit tests; real hosted crash/failover still OPEN. [Evidence](evidence/2026-11-07-node-tick-http-shutdown.md).
- [ ] Hosted long-running scheduled pruning and orphan deletion behavior, crashes and retry reliability (local failure isolation and database tests PASS)
- [x] Node trusted-proxy client-IP hardening: ignores attacker-supplied CF-Connecting-IP, uses final validated X-Forwarded-For peer, focused spoofing tests pass
- [x] **Canonical auth quota address identity (local):** normalized equivalent IPv6 spellings to one stable rate-limit key and rejected ambiguous leading-zero IPv4 octets, retaining final XFF entry and conservative unknown-IP quota. Focused RED→GREEN regression PASS, without relaxing proxy trust. Deployed proxy validation remains OPEN. [Evidence](evidence/2026-11-01-proxy-ip-rate-limit-canonicalization.md).
- [x] Parallel API test migrations protected with test-only Vitest global setup, verified on new PostgreSQL database; strict production environment-contract gate unchanged
- [x] **Local malformed project-selector cookie resilience:** input `montral_project=%ZZ`/truncated percent escapes/invalid UTF-8 no longer raises `URIError` for authenticated requests; bad selection falls back to normal authorized project while the existing membership/role checks remain enforced. Real PostgreSQL session E2E and focused regression; hosted proxy abuse testing is still OPEN. [Evidence](evidence/2026-11-01-malformed-project-cookie-resilience.md).
- [x] **Local RDAP response cancellation and deadline:** public-only HTTPS RDAP body reader now uses the fetch AbortSignal for a true total body deadline, and error/over-budget/aborted streams never await hostile nonsettling cancellation. Three synthetic RED stream hangs → GREEN **16/16** focused RDAP cases and complete **1,024/1,024** supported-Node local package suite, while 1-MiB cap, SSRF/no-redirect policy and expiration caching remain. Hosted registry egress and external load unqualified. [Evidence](evidence/2026-11-02-rdap-body-abort-cancel-availability.md).
- [x] **Local outbound HTTP response cap cancellation resilience:** shared monitor, probe, DNS and alert response reader returns the capped decoded bytes without awaiting hostile streaming `cancel()`, releases lock and preserves small responses. Synthetic RED indefinite cap exit → GREEN **16/16** focused networking security tests and **1,012/1,012** supported-Node resource-bounded full local tests on a new disposable database. Actual hosted egress/load remains OPEN. [Evidence](evidence/2026-11-01-http-response-cap-nonblocking-cancel.md).
- [x] **Node reverse-proxy socket-peer defense in depth:** exact allowlisted TCP proxy peer is required before accepting XFF; direct/mismatched/malformed peers fall back to shared unknown-IP quota, with synthetic regression. Hosted real reverse-proxy and firewall qualification still OPEN. [Evidence](evidence/2026-11-07-node-socket-proxy-allowlist.md).
- [ ] Hosted reverse-proxy configuration and rate-limit abuse testing (correct append-only X-Forwarded-For and backend network isolation still unverified)
- [x] PostgreSQL edition DDL migrations serialized per database via transactional advisory lock; 4 independent 1-connection pools on a fresh test DB and atomic rollback verified
- [ ] Hosted multi-replica migrations, Cloudflare Hyperdrive limits, managed PostgreSQL privilege and failover qualification (local 4-replica concurrency test PASS)
- [x] Webhook text ingress rejects malformed UTF-8 and raw NUL before SQL (HTTP 422) with real PostgreSQL E2E coverage
- [x] Missing-client-IP auth fallback rate buckets and per-email signup quota (3/hour), including forged forwarding-header regression
- [x] **Local slow-stream email-auth timeout:** cloned 16-KiB bounded body now has one 10-second global read deadline across low-rate chunks. Public email-auth routes return HTTP 408 with no-store/no-referrer/nosniff before provider execution; no wait for clone/original cancellation and existing budget/quota semantics preserved. RED indefinite body → GREEN synthetic helper and real PostgreSQL 10/10 focused, plus **1,007/1,007** supported-Node full local package tests on a fresh database. Hosted ingress/abuse-load OPEN. [Evidence](evidence/2026-11-01-auth-email-slow-stream-wallclock.md).
- [ ] Hosted unknown-IP shared-quota usability, CAPTCHA/bot defenses, credential-guessing load and reverse-proxy abuse testing
- [x] Local outbound provider error/log hardening: subscriber notification ledgers, alert retry failures, custom-header binding warnings and monthly-report email diagnostics do not echo arbitrary external exception text (synthetic credential-in-error regression); external reverse-proxy/provider logs still unqualified
- [x] Local scheduler log redaction: queue, claim release, housekeeping, individual checks, inconclusive probes and delivery-history failures no longer print raw exception/provider text; hourly purge fails independently. 3 synthetic regressions and Mac **864/864** tests plus Chromium/SMTP loopback PASS (not hosted log-review). [Evidence](evidence/2026-10-31-scheduler-error-log-privacy-isolation.md)
- [x] **Local channel-test provider diagnostic redaction:** `POST /channels/:id/test` no longer returns or persists raw third-party/SMTP exception messages; reuses vetted delivery-error categories for HTTP 502 and failed audit. A synthetic SMTP exception private-marker RED/GREEN E2E on PostgreSQL confirms no marker appears in the HTTP body or delivery ledger; unconfigured-provider explanation preserved. Hosted reverse-proxy/provider logs still OPEN. [Evidence](evidence/2026-11-01-channel-test-provider-error-redaction.md).
- [x] **Local subscription confirmation provider-log privacy:** `POST /public/status/:slug/subscribe` no longer logs raw third-party SMTP/provider errors or private recipient details. Real PostgreSQL RED (private marker logged) → GREEN (constant only), retaining non-enumerating 200 response and unconfirmed pending row. Hosted SMTP/reverse-proxy logs remain OPEN. [Evidence](evidence/2026-11-01-subscription-confirmation-error-log-redaction.md).
- [x] **Local APNs token error-log redaction:** failed dead-device deletion and best-effort push-channel provisioning no longer log exception text containing Apple device token or DB secrets. Synthetic token/marker RED→GREEN unit/Hono tests 21/21, preserving send/register behavior; external APNs and production log audit still OPEN. [Evidence](evidence/2026-11-01-apns-device-token-error-log-privacy.md).
- [x] **APNs reply-body memory cap (local):** byte-exact 64-KiB max for both Workers fetch and Node HTTP/2, rejects and cancels/aborts oversized or nonterminating streams rather than allocating without bound. Synthetic endless Worker HTTP 410 RED (test SIGKILL) → bounded GREEN plus split-UTF8/normal JSON checks, focused 23/23. External APNs, load and Apple production delivery still OPEN. [Evidence](evidence/2026-11-01-apns-streamed-response-memory-budget.md).
- [x] **APNs Node HTTP/2 incomplete-stream fail-closed (local):** synthetic `close` and `aborted` before `end` are immediate retryable transport failures, not silent ten-second hangs or potentially completed 410 dead-token responses. In-process protocol RED 2/4 → GREEN 27/27 combined APNs tests, no new remote credentials or transport activation. Apple and live regional load remain OPEN. [Evidence](evidence/2026-11-01-apns-http2-incomplete-stream-failclosed.md).
- [x] **Local unexpected API and account security-notice log privacy:** synthetic private provider/exception data from generic Hono errors and post-password-reset notification is never printed; fixed category logging preserves 500 response, successful reset and new-password signin. Real PostgreSQL RED 2/2 → GREEN 2/2. Hosted access/proxy/provider logs still OPEN. [Evidence](evidence/2026-11-01-api-security-error-log-redaction.md).
- [x] **Local authenticated JSON request bodies:** workspace creation, preferred language and manual monitor checks now reject >1-KiB request bodies early. Monitor import/preview retain existing 4-MiB cap with new strict 10-second total body deadline and nonblocking cancellation; real mounted PostgreSQL tests prove previous 201/200/404 overbudget acceptance and new 413/408 rejection without DB import. Full local **1,038/1,038** package tests and all supported-runtime builds/types/source checks PASS. Existing import and HTTP permission behavior maintained. No hosted ingress qualification. [Evidence](evidence/2026-11-02-bounded-authenticated-json-request-bodies.md).
- [x] **Local regional probe and capability response read deadlines:** 16-KiB signed probe replies and 4-KiB capability discovery now apply original fetch AbortSignals to body reads, and HTTP refusals never await nonsettling cancellation. Four synthetic RED stalls → GREEN **25/25** focused network/regional tests and full **1,029/1,029** supported-Node local package suite. No false target outages or unadvertised advanced-request delivery. Actual multi-region egress and hostile load remain OPEN. [Evidence](evidence/2026-11-02-remote-probe-response-reads-deadline.md).
- [x] **Local remote-probe response budget and diagnostic privacy:** streaming 16-KiB strict cap cancels oversized or endless remote probe replies and refuses to count them as actual monitor failures; raw fetch error messages no longer leak through region summaries/logs. Synthetic RED 2/3 → GREEN 30/30 combined probe/request tests. Hosted probe networks/real load remain OPEN. [Evidence](evidence/2026-11-01-remote-probe-response-budget-and-diagnostics.md).
- [x] **Local public subscriber signup input hardening:** 12-KiB streaming JSON limit and one 10-second wall-clock deadline refuse oversized/slow public subscription POSTs before Hono JSON parse or any subscriber/email side effects, with private response headers. RED synthetic 24-KiB forged-length 404 → GREEN 413, stalled stream 408, 200-UUID valid input retained. Local **11/11** token-privacy tests, supported-Node full **1,021/1,021** package tests, types/builds and donor/brand checks PASS; hosted exact-SHA CI and external ingress/SMTP remain separate. [Evidence](evidence/2026-11-01-public-subscribe-stream-body-budget.md).
- [x] **Local public unsubscribe slow-stream read deadline:** a one-byte no-close POST previously remained pending indefinitely even under the existing 1-KiB cap (mounted synthetic RED). A single 10-second wall-clock timeout now sends privacy-protected HTTP 408 before deleting any subscriber; nonsettling cancellation never blocks refusal. Existing RFC 8058 200, HTML 303 and oversize 413 retained. **7/7** focused and **1,017/1,017** supported-Node resource-bounded full local tests PASS; hosted socket/ingress still unqualified. [Evidence](evidence/2026-11-01-public-unsubscribe-slow-stream-deadline.md).
- [x] **Local public unsubscribe request-body budget:** strict 1,024-byte streaming limit rejects oversized/endless requests before any subscriber mutation, cancels upstream without waiting and preserves privacy headers; RFC 8058 one-click and ordinary form submissions still behave as before. Synthetic RED 200 → GREEN 413, 5/5 focused regression tests. Hosted abuse/ingress timeout qualification remains OPEN. [Evidence](evidence/2026-11-01-public-unsubscribe-request-body-budget.md).
- [x] **Public authentication email-quota body memory guard (local):** byte-exact 16-KiB bounded clone streaming on five password/email auth paths, rejects oversized bodies HTTP 413 before invoking provider; handles incorrect Content-Length, preserves normal downstream body and shared per-email quotas. Synthetic RED 32-KiB parse → GREEN 4/4 helper and 4/4 real-PostgreSQL hardening checks. Hosted ingress/rate-load qualification remains OPEN. [Evidence](evidence/2026-11-01-auth-email-request-body-memory-budget.md).
- [x] **Narrow local PostgreSQL auth-quota concurrency qualification:** 40 concurrent repository operations enforce exact 7/33 budget, and two API instances share canonical IPv6/per-email counters (24 requests 15/9) without cross-account quota interference (36 requests, 15/3 per account). Three repeat runs on same DB PASS after synthetic IP isolation. **Hosted load, representative latency, ingress topology and managed-DB failover still OPEN.** [Evidence](evidence/2026-11-01-auth-quota-cross-replica-bounded-burst.md).
- [x] **Local public webhook over-budget cancel-stall handling:** fixed 32-KiB body reader no longer awaits an uncooperative stream cancellation before answering HTTP 413; verifies no event captured and token URL response privacy headers preserved. Synthetic RED stalled reader → GREEN 9/9, including direct and mounted route tests. Real hosted abuse/ingress and capacity OPEN. [Evidence](evidence/2026-11-01-webhook-body-cancel-stall.md).
- [x] **Local authenticated webhook Inbox creation size gate:** 4-KiB byte-exact streamed cap rejects oversized JSON, forged `Content-Length`, and stalled cancellation with HTTP 413 before minting a token or inserting a row. Strict input schema/manager access/tenant scope and privacy headers retained; RED old 8-KiB 400 → GREEN 12/12 focused regression tests. Real hosted ingress/load remains OPEN. [Evidence](evidence/2026-11-01-webhook-inbox-create-body-budget.md).
- [x] **Local webhook slow-sender wall-clock deadline:** fixed public receiver 32-KiB reader to reject stalled or byte-drip bodies after a total 10-second read window with HTTP 408, no event persistence, and private headers; a non-settling cancellation cannot keep the request open. RED infinite-read reproduction → GREEN 11/11 focused webhook tests, 19/19 integrated webhook tests and 1,003/1,003 full supported-Node package tests on a fresh disposable database. **Hosted ingress, socket capacity, and hostile load still OPEN.** [Evidence](evidence/2026-11-01-webhook-slow-sender-total-read-deadline.md).
- [x] **Local authenticated inbox slow-stream timeout:** one 10-second wall-clock read budget rejects indefinitely open or byte-drip inbox-creation request bodies with HTTP 408 before token minting/SQL insertion; preserves no-store/no-referrer/nosniff/noindex and all earlier 4-KiB size/manager scope checks. RED stalled-read reproduction → GREEN **16/16** focused unit tests and **1,005/1,005** supported-Node local package tests on a fresh database. Hosted ingress/socket-load still OPEN. [Evidence](evidence/2026-11-01-webhook-inbox-creation-slow-stream-deadline.md).
- [ ] Hosted reverse-proxy/access-log bearer-token URL scrubbing, at-rest encryption/key rotation, data-export/privacy review and abuse-load evaluation for captured webhook payloads; HTTP privacy headers alone are not a substitute
- [x] Local 42-table PostgreSQL restore checks per-table SHA-256 normalized-content digests before/after dump and after restore; 128 synthetic organizations/projects/monitors/status pages/channels, equal-row-count tamper detection, and locally replayed CI restore step passed (NOT byte-exact WAL or hosted PITR)
- [x] Local disposable pg_dump/pg_restore of 42 tables, including six populated tables (128 synthetic organizations, projects, monitors, status pages and channels), validates every table count and source stability without modifying the source; NOT hosted PITR or full content fidelity
- [x] **Local synthetic-only monthly content-retention race correction:** reproduced a two-snapshot deletion despite concurrent unresolved recipient writes; a bounded table SHARE lock now serializes the disposable rehearsal, and two focused concurrency regressions passed. **Production policy, efficient coordination and live purge remain unapproved.** [Evidence](evidence/2026-10-31-retention-concurrent-recipient-serialization.md)
- [x] **Node/Cloudflare operational exception-log privacy (local):** runtime SMTP verification, PostgreSQL startup, queue, monitor scheduler, maintenance and dev cron never log raw `Error` or provider/DB `.message`; Worker scheduled rejection is sanitized without changing maintenance or retry semantics. RED 3/3 runtime source guards → GREEN 3/3; actual Node binary plus localhost SMTP error-marker injection confirms logs suppress synthetic secret. New hosted CI negative control, full **1,041/1,041** supported-Node local tests, all builds/typechecks/638 hash scans PASS; real reverse-proxy/provider logging OPEN. [Evidence](evidence/2026-11-02-node-worker-operational-log-privacy.md).
- [x] **Local restore catalog fidelity with destructive negative control:** 46-table full-content restore previously PASSED despite a deliberately disabled `monthly_report_content` immutability trigger (RED). Now verifies source-stable SHA-256 catalog fingerprints for columns, table/RLS settings, triggers/enabled status, indexes, constraints, functions, views and policies (GREEN); permanent disposable-only corruption test added to hosted CI after normal restore. Local valid restore and synthetic corruption both PASS as expected, with full supported-Node **1,038/1,038** package tests and all typechecks/build/source checks PASS. **Live managed DB PITR / failover / offsite restore still OPEN.** [Evidence](evidence/2026-11-02-restore-catalog-fidelity-negative-control.md).
- [ ] Production database disaster recovery/PITR, resilience, incident drill and sustained load tests (local disposable pg_dump/restore PASSED)
- [x] Test-mode-only Lemon Squeezy checkout and HMAC webhook simulator, one-time intent binding, idempotency and stale-event tests
- [x] Merchant webhook HMAC and billing-event digest use byte-exact streamed request payload; only **after HMAC verification** is strict UTF-8 JSON decoded. Signed malformed UTF-8 rejects HTTP 400, altered bytes with old HMAC reject 401; real PostgreSQL red-to-green E2E
- [x] Equal provider-timestamp collision cannot reactivate paid entitlements after signed cancellation/expiry, including legacy same-provider `subscription_created` replay; shorter cancellation deadline and genuinely new provider after expiry permitted (real PostgreSQL red-to-green regression)
- [x] Single pending sandbox checkout per workspace via PostgreSQL advisory-locked reservation; eight simultaneous authenticated attempts produce exactly one checkout
- [x] Old duplicate intents cannot replace an active subscription from a different provider, with signed provider ID validation under the same lock
- [x] Cancellation paid-access deadline enforced directly from the signed provider `ends_at`, even without a subsequent expiry callback; absent/expired deadline immediately revokes preview paid access
- [x] Test-mode-only entitlement assertions, checkout-intent-before-provider race regression, and failed checkout cleanup checked on real PostgreSQL
- [x] Migration upgrade from earlier preview SQL function to eight-argument deadline-aware function tested on a disposable legacy-schema clone
- [x] Optional PostgreSQL atomic credit/email metering and plan caps under concurrent test requests
- [x] **Sandbox billing signed callback read deadline (local):** 64-KiB raw HMAC payload upload has one 10-second total wall-clock budget; stalled callback returns HTTP 408 without changing billing events, while over-budget HTTP 413 no longer awaits nonsettling cancellation. Synthetic RED two indefinite waits → GREEN **20/20** focused unit+real PostgreSQL tests and **1,010/1,010** resource-bounded full local package tests; transparent evidence records two preceding non-green load/concurrency runs. Private headers and HMAC/test-mode semantics intact. External merchant and hostile ingress still OPEN. [Evidence](evidence/2026-11-01-sandbox-billing-callback-stream-deadline.md).
- [x] **Local sandbox checkout plan-selection body guard:** manager-only test checkout now enforces a byte-exact 2-KiB JSON body cap and one total 10-second read window, refusing HTTP 413/408 without minting a one-time nonce, reserving a PostgreSQL intent or contacting any provider; private response headers retained. Synthetic RED 8-KiB 400 → GREEN 413, direct slow stream and full mounted HTTP 408, focused **23/23** synthetic unit/real PG tests and **1,015/1,015** full supported-Node local package tests on a clean database. Real merchant/provider and production activation remain OPEN. [Evidence](evidence/2026-11-01-sandbox-checkout-selection-body-budget.md).
- [ ] Real Lemon Squeezy test-store checkout + authentic provider callbacks (no connected merchant yet)
- [ ] Production merchant onboarding, settlement validation, real billing, cancellation, refunds, chargebacks and proration
- [x] Optional monthly reports fail closed on unavailable/invalid email quota. Pre-send preparation/ledger failures now conditionally release matching PostgreSQL monthly claims for retry during reporting window, with 13 focused tests and real PostgreSQL verification. Ambiguous provider outcomes intentionally never requeue; a durable per-recipient outbox remains unqualified
- [x] Monthly report HTML/text and recipient **preflight before quota/provider call**: malformed data releases only safe unattempted claims and does not starve healthy workspaces. Three regressions and full **878/878 Mac suite** PASS. This is **not** a durable recipient outbox; [evidence](evidence/2026-10-31-monthly-report-mail-preflight.md).
- [x] **Staged database only:** monthly-report recipient outbox schema with immutable org/month/owner reservation, first-attempt CAS, terminal uncertain/accepted states, owner/email/opt-out checks and isolation; nine real Postgres tests PASS, including legacy upgrade; Mac **887/887** full suite PASS. **No production sender activation, idempotent metering, or exactly-once SMTP proof.** [Evidence](evidence/2026-10-31-monthly-outbox-postgres-foundation.md)
- [x] **Staged metering only:** idempotent one-email usage reservation keyed by organization/UTC accounting month/logical recipient, shared advisory lock with existing budget and atomic rollback; seven real Postgres regressions and **894/894 Mac tests** PASS. **Sender integration and atomic coordination with outbox remain OPEN; do not enable live sending.** [Evidence](evidence/2026-10-31-idempotent-email-quota-reservation.md)
- [x] **Staged single-transaction outbox + metering claim** with recipient row locking, owner/email and UTC month validation, terminal denied/uncertain replay semantics, and rollback of outbox + ledger + idempotency row. Eight real PostgreSQL synthetic cases and the **902/902** Mac suite PASS. **No live SMTP sender integration, crash recovery, or exactly-once provider proof.** [Evidence](evidence/2026-10-31-atomic-monthly-outbox-quota-claim.md)
- [x] **Staged internal monthly outbox dispatcher** uses persisted per-user addresses and the single-transaction claim, sends each provider attempt at most once, persists acceptance/uncertain states, and never retries after ambiguous timeout/failed result write. Ten synthetic real-PostgreSQL E2E checks and Mac 912/912 tests PASS. **Actual scheduler/SMTP outbox rollout and operator reconciliation are NOT enabled or qualified.** [Evidence](evidence/2026-10-31-staged-monthly-outbox-dispatcher.md)
- [x] **Staged atomic monthly materialization and prepared-only recovery:** workspace claim and owner snapshots commit together; legacy org-only claims are never guessed safe to replay; a staged batch can recover after a simulated restart. Seven DB and six batch E2E tests, Mac **925/925** full suite and local restore drills PASS. **Production scheduler rollout, hosted failover and external-provider crash/acknowledgment testing remain OPEN; actual local process-kill evidence is now recorded separately.** [Evidence](evidence/2026-10-31-atomic-monthly-materialization-recovery.md)
- [x] **Real macOS `SIGKILL` recovery drill (local/synthetic only):** killed detached Node worker groups within a PostgreSQL owner-snapshot transaction, after a commit, after an `attempted` quota debit and after fsynced synthetic SMTP acceptance. Verified rollback, one-time charges, restart recovery, no resend and preservation of old legacy-claim safety. **Mac 941/941 package tests, local Chromium/SMTP and 45-table restore PASS; real SMTP provider, deployed network failures and scheduler activation remain OPEN.** [Evidence](evidence/2026-10-31-real-process-kill-monthly-outbox.md)
- [x] **Legacy/staged monthly claim collision protection:** legacy `claimMonthlyReports` refuses any workspace/month with staged recipient records, even on a manually reset claim; mixed concurrent old/new workers serialize through PostgreSQL setting locks. Default-OFF `MONTRAL_MONTHLY_REPORTS_PAUSED` halts new legacy reports only, without stopping monitors/incidents; no staged production activation. Three DB and two scheduler tests plus **946/946 Mac package tests**, five real SIGKILL boundaries and 45-table/118-synthetic-workspace SHA-256 restore PASS. **Rollout plan, external SMTP, hosted failover remain OPEN.** [Evidence](evidence/2026-10-31-legacy-monthly-claim-transition-safety.md)
- [x] **Read-only local monthly transition preflight:** parameterized single PostgreSQL REPEATABLE READ READ ONLY snapshot and redacted aggregate checks for historical org-only claims, in-flight/ambiguous deliveries, outbox mismatches and reservations. Loopback `montral_test_*` only, never an SMTP or deploy trigger. **950/950 Mac tests, real SIGKILL, browser/SMTP loopback and 45-table restore PASS.** **Independent external-provider verification, hosted CI, rollout/rollback and managed database recovery remain OPEN.** [Evidence](evidence/2026-10-31-readonly-monthly-transition-preflight.md)
- [x] **Staged immutable monthly report content:** 0043 stores one private workspace/month payload, SQL trigger rejects updates, concurrent first-writer-wins transactions, subsequent owner sends render that fixed payload. No late snapshot after any previous attempted mail. **955/955 Mac package tests, real SIGKILL, Chromium/SMTP loopback and 46-table restore PASS. Production scheduler migration, private report snapshot retention and external SMTP verification remain OPEN.** [Evidence](evidence/2026-10-31-once-frozen-monthly-report-content.md)
- [x] **Staged content retention rehearsal (local/synthetic only):** aggregate read-only analysis, separate guarded `montral_test_*` loopback-only deletion simulation for 180–3650 day explicit test windows. No automatic deletion; preserves prepared/attempted/uncertain/unknown cases and all mail/usage/review evidence. **Mac 959/959 package tests, real SIGKILL, browser/SMTP loopback and 46-table restore PASS. Formal retention policy, production authorization, provider checks and hosted CI remain OPEN.** [Evidence](evidence/2026-10-31-synthetic-monthly-content-retention-rehearsal.md)
- [x] **Staged internal monthly outbox reconciliation:** additive `0042` audit, one decision per recipient, current-owner role check, time safety gate, SHA-256 evidence and transactionally coupled state update. Nine PostgreSQL synthetic regressions and Mac **934/934** full suite/45-table restore PASS. **Actual authenticated operator interface, external provider verification and deployed rollout remain OPEN.** [Evidence](evidence/2026-10-31-staged-monthly-reconciliation.md)
- [x] **Staged owner-session reconciliation API** (explicit flag OFF by default) with real Better Auth session, current workspace owner, anti-CSRF Origin check, strict evidence acknowledgment and persistent rate limit; four synthetic Hono/PostgreSQL cases and **938/938 Mac tests** PASS. **Operator UI, independent SMTP provider verification, hosted CI and production authorization remain OPEN.** [Evidence](evidence/2026-10-31-owner-session-reconciliation-route.md)
- [x] **Staged owner-only review page + redacted pending API:** capped, mature unreviewed state listing with no emails/evidence values, hidden React reviewer at `/app/mail-review`, explicit acknowledgement; no nav link or enabled server flag. **941/941 Mac tests, real Chromium default-off screen, and 45-table/118-synthetic-workspace restore PASS. Provider-verification policy and production activation remain OPEN.** [Evidence](evidence/2026-10-31-staged-mail-review-ui.md)
- [x] Subscriber/critical-alert email quota refuses malformed granted counts (safe integer 0..requested only); nine synthetic focused cases passed on Mac. Emergency usage-ledger exceptions intentionally fail open for alert availability.
- [x] Local Mac worktree requalification: 633 API + 86 PostgreSQL + 20 probe + 122 web = **861/861**, TypeScript, API/web/probe production builds and real Node/PostgreSQL smoke PASS. Browser, SMTP loopback and SHA-256 restore drills passed; **hosted CI remains blocked**. [Evidence](evidence/2026-10-31-mac-requalification-credit-grant-guard.md)
- [x] Local credit allowance guard accepts only safe integers 0..requested; malformed successful grants skip billable probes but preserve zero-cost heartbeat; metering exceptions intentionally fail open with secret-safe logs. Eight synthetic regressions passed. [Mac evidence](evidence/2026-10-31-mac-requalification-credit-grant-guard.md)
- [x] **Local database handshake response cap:** shared Redis/MySQL/Postgres probe reply assembly rejects an unterminated >64 KiB response before expanding accumulated buffer; real localhost red/green test and existing protocols pass. Full hosted probe abuse/throughput testing remains open. [Evidence](evidence/2026-10-31-database-probe-response-budget.md).
- [x] **Local synthetic monthly-outbox calendar-rollover fixture repair:** 12 E2E failures on November 1 traced to hard-coded September/October dates in a staged sender test versus actual UTC billing month. Both test fixtures now use current UTC month + `previousMonth`, preserving all production limits and explicit reporting-window rejection; 21/21 focused real PostgreSQL outbox cases PASS. **Production billing period and load qualification still OPEN.** [Evidence](evidence/2026-11-01-calendar-stable-monthly-outbox-e2e.md).
- [ ] Production usage quota/cost/load validation and period aligned with subscription renewal
- [x] Local Email binding custom-header compatibility retries only explicitly rejected header schemas, not unrelated post-acceptance errors mentioning `header`; synthetic 1-vs-2 mail attempts and token-log regressions verified (real provider remains unqualified)
- [x] Local subscriber branding fallback and per-recipient preparation isolation: failed nonessential white-label entitlement lookups default to branded mail without bypassing access policy or quota; malformed recipient preparation does not abort peers. Four regression tests, **875/875 Mac suite**, local Chromium/SMTP PASS; real provider still unqualified. [Evidence](evidence/2026-10-31-subscriber-branding-outage-isolation.md)
- [ ] Domain, **configured** customer email deliverability (without a provider, signup preview cannot deliver verification and alert ledger correctly reports failure), cost budgets and capacity plan
- [x] **Subscriber contact-list authorization (local):** `GET /status-pages/:id/subscribers` now requires current owner/admin role, like subscriber removal. Real PostgreSQL RED (member 200) → GREEN (403) with owner 200, other-tenant 404, anonymous 401 and live role promotion/revocation; ordinary non-contact status reads still work. Hosted/privacy assessment remains OPEN. [Evidence](evidence/2026-11-01-status-subscriber-contact-access.md).
- [ ] Privacy, terms, accessibility and commercial/legal readiness review
- [ ] Explicit user decision to publish the SaaS (`GREEN LIGHT MONTRAL`). Until then **do not deploy**. (The repository itself is public with the owner's approval.)

Latest local evidence: [Billing/scope qualification](evidence/2026-10-30-billing-scope-qualification.md) and [earlier baseline](evidence/2026-10-30-local-postgres-qualification.md).

Billing preview contract and detailed limits: [Billing sandbox](BILLING-SANDBOX.md).

Local browser + restore details: [qualification report](evidence/2026-10-30-browser-backup-qualification.md).

Local Cloudflare-runtime evidence: [Edge workerd qualification](evidence/2026-10-30-edge-workerd-qualification.md).

Billing lifecycle and backward-compatibility evidence: [2026-10-30 qualification](evidence/2026-10-30-billing-lifecycle-qualification.md).

Webhook burst and deletion-race details: [2026-10-30 atomic capture report](evidence/2026-10-30-atomic-webhook-capture-qualification.md).

Scheduler failure isolation and sandbox nonce cleanup: [2026-10-30 maintenance evidence](evidence/2026-10-30-maintenance-isolation-qualification.md).

Atomic checkout reservation/legacy intent compatibility: [2026-10-30 checkout qualification](evidence/2026-10-30-checkout-race-qualification.md).

Trusted reverse-proxy IP attribution: [2026-10-30 local qualification](evidence/2026-10-30-trusted-proxy-ip-qualification.md).

Local multi-replica migration/rollback evidence: [2026-10-30 qualification](evidence/2026-10-30-multireplica-migrations-qualification.md).

Text webhook input and no-IP auth rate-limit evidence: [2026-10-30 qualification](evidence/2026-10-30-webhook-auth-input-qualification.md).

Expanded real Chromium monitor journey: [2026-10-31 qualification](evidence/2026-10-31-browser-monitor-qualification.md).

Real Chromium manual incident lifecycle: [2026-10-31 qualification](evidence/2026-10-31-browser-incident-lifecycle-qualification.md).

Local auto-incident and synthetic email alert lifecycle: [2026-10-31 qualification](evidence/2026-10-31-automatic-incident-alert-lifecycle.md).

Production Node SMTP over loopback and cron-driven automatic down/recovery delivery: [2026-10-31 qualification](evidence/2026-10-31-local-smtp-cron-qualification.md).

Unconfigured email token-privacy and delivery-accounting evidence: [2026-10-31 local qualification](evidence/2026-10-31-email-fallback-privacy-qualification.md).

Bearer webhook receiver HTTP privacy header qualification: [2026-10-31 local evidence](evidence/2026-10-31-webhook-secret-response-privacy-qualification.md).

Subscription confirmation/unsubscribe token response privacy and supported Node qualification: [2026-10-31 local evidence](evidence/2026-10-31-status-subscription-token-privacy-qualification.md).

Billing signed equal-timestamp replay/paid-access hardening: [2026-10-31 local qualification](evidence/2026-10-31-billing-equal-timestamp-ordering-qualification.md).

Byte-exact signed sandbox merchant webhook qualification: [2026-10-31 local evidence](evidence/2026-10-31-billing-raw-byte-hmac-qualification.md).
