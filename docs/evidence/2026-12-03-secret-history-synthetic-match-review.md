# Historical secret scanner match review

The history scan reported one `generic-api-key` match in commit `8994a95683d9ab07cb66b6d855868bdcfed68d13`, at `apps/web/src/lib/operator-api.test.ts:143`.

The line is a fixed UUID in a mocked response-validation test. The test supplies a different expected credential version and verifies that the API client rejects the mismatch. It does not contain or exercise an authentication credential, provider secret, or live endpoint. The exact line hash is `bfbc0136ff2fcb7d5b254588dea90c7edb5b820697a4054fc807ddde2da4031f`.

The historical allowance is restricted to this full commit, path, line, detector rule, line hash, and one match. The history verifier rejects changed source, additional occurrences, different commits or rules, and stale allowances. Other historical matches remain blocked and require their own review.
