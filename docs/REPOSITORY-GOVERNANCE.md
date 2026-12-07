# Montral Repository Governance

- **Issue `#158`**: Remains **OPEN** until the repository owner applies and verifies the declarative ruleset on GitHub (`TheHalfMoon/Montral`). Automated workflows and agents **never** silently mutate live branch protection or repository rulesets.

## Declarative `main` Branch Ruleset

The desired branch protection ruleset is versioned in [`docs/governance/main-branch-ruleset.json`](./governance/main-branch-ruleset.json):

- Disallow branch deletion and force pushes (`deletion`, `non_fast_forward`).
- Enforce linear history (`required_linear_history`).
- Require pull requests with at least 1 approval, stale-review dismissal on new pushes, and resolved review threads.
- Require strict status checks covering all 12 CI workflows (`Montral app CI`, `Montral browser checks`, `Montral cross-browser and accessibility`, `Montral Docker Compose qualification`, `Montral failover qualification`, `Montral load qualification`, `Montral macOS PostgreSQL 18 qualification`, `Montral source integrity`, `Montral Terraform provider`, `Montral upgrade, rollback and disaster recovery`, `Montral CodeQL code scanning`, and `Windows Docker prerequisite safety`).

## Owner Application Procedure

After reviewing `docs/governance/main-branch-ruleset.json`, the repository owner can create or update the ruleset in GitHub Settings -> Rules -> Rulesets (or via `gh api --method POST repos/TheHalfMoon/Montral/rulesets --input docs/governance/main-branch-ruleset.json`) and then close `#158` once verified.
