# Montral Repository Governance

- **Issue `#158`**: Remains **OPEN** (`Prelaunch gate: correct hosted-plan claims and placeholder legal/privacy pages`).
- **Branch Protection / Rulesets on `TheHalfMoon/Montral` `main`**: Currently unconfigured (`rulesets=0`) as an open repository governance gap. Automated workflows and agents **never** silently mutate live branch protection or repository rulesets on GitHub.

## Declarative `main` Branch Ruleset

The desired branch protection ruleset is versioned in [`docs/governance/main-branch-ruleset.json`](./governance/main-branch-ruleset.json):

- Disallow branch deletion and force pushes (`deletion`, `non_fast_forward`).
- Enforce linear history (`required_linear_history`).
- Require pull requests with at least 1 approval, stale-review dismissal on new pushes, and resolved review threads.
- Require strict status checks covering the exact 23 GitHub check-run `context` names emitted across Montral's 12 CI workflows (verifiable via `gh api repos/TheHalfMoon/Montral/commits/<sha>/check-runs`).

## Owner Application Procedure

After reviewing `docs/governance/main-branch-ruleset.json`, the repository owner can create or update the ruleset in GitHub Settings -> Rules -> Rulesets (or via `gh api --method POST repos/TheHalfMoon/Montral/rulesets --input docs/governance/main-branch-ruleset.json`, optionally adding `"integration_id"` per app check in GitHub's Ruleset API if scoping to GitHub Actions/CodeQL).
