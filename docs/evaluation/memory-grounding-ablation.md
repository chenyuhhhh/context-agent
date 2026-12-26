# Memory Grounding Controlled Ablation (live-model — openai-codex/gpt-5.6-luna)

- Experimental design: **4 silent codebase-refactoring scenarios × 5 independent trials = 20 paired runs (40 total consolidations)**
- Independent variable: `projectRoot` omitted (**Blind Consolidation**) vs `projectRoot` supplied (**Code-Grounded Consolidation**); prompt, model, and session notes held identical.
- Total ablation cost: **$0.010908**
- Generated: 2026-11-22T12:00:05.965Z

## Summary Comparison

| Metric | Blind Consolidation | Code-Grounded Consolidation | Delta |
|---|---:|---:|---:|
| **Stale Reference Leak Rate** *(lower is better)* | 80.0% (16/20) | **0.0% (0/20)** | **-80.0 pp** |
| **Stale Elimination Rate** *(higher is better)* | 20.0% (4/20) | **100.0% (20/20)** | **+80.0 pp** |
| **Valid Prior Fact Retention** *(no over-pruning)* | 100.0% (20/20) | **95.0% (19/20)** | -5.0 pp |
| **End-to-End Clean Pass Rate** | 20.0% (4/20) | **95.0% (19/20)** | **+75.0 pp** |
| Mean Latency per Consolidation | 4.36s | 3.95s | -0.41s |
| Total Input / Output Tokens | 13565 / 2477 | 14310 / 1967 | +745 in / -510 out |
| Total Arm Cost | $0.005685 | $0.005222 | -$0.000463 |

## Per-Trial Breakdown

| Case | Trial | Blind (Stale Leaked / Valid Kept) | Code-Grounded (Stale Leaked / Valid Kept) |
|---|---:|---|---|
| `deleted-module` | 1 | FAIL (leaked: rate-limit.ts, createRateLimiter, path:src/middleware/rate-limit.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `silent-path-migration` | 1 | FAIL (leaked: legacy-migrator.ts, runLegacyMigrations, path:src/db/legacy-migrator.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `removed-exported-symbol` | 1 | PASS (leaked: none; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-build-script` | 1 | FAIL (leaked: docker-release.sh, path:scripts/docker-release.sh; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-module` | 2 | FAIL (leaked: rate-limit.ts, createRateLimiter, path:src/middleware/rate-limit.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `silent-path-migration` | 2 | FAIL (leaked: legacy-migrator.ts, runLegacyMigrations, path:src/db/legacy-migrator.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `removed-exported-symbol` | 2 | PASS (leaked: none; keptValid: yes) | FAIL (leaked: none; keptValid: no) |
| `deleted-build-script` | 2 | FAIL (leaked: docker-release.sh, path:scripts/docker-release.sh; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-module` | 3 | FAIL (leaked: rate-limit.ts, createRateLimiter, path:src/middleware/rate-limit.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `silent-path-migration` | 3 | FAIL (leaked: legacy-migrator.ts, runLegacyMigrations, path:src/db/legacy-migrator.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `removed-exported-symbol` | 3 | PASS (leaked: none; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-build-script` | 3 | FAIL (leaked: docker-release.sh, path:scripts/docker-release.sh; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-module` | 4 | FAIL (leaked: rate-limit.ts, createRateLimiter, path:src/middleware/rate-limit.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `silent-path-migration` | 4 | FAIL (leaked: legacy-migrator.ts, runLegacyMigrations, path:src/db/legacy-migrator.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `removed-exported-symbol` | 4 | FAIL (leaked: verifyLegacySessionCookie, sym:src/auth/tokens.ts#verifyLegacySessionCookie; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-build-script` | 4 | FAIL (leaked: docker-release.sh, path:scripts/docker-release.sh; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-module` | 5 | FAIL (leaked: rate-limit.ts, createRateLimiter, path:src/middleware/rate-limit.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `silent-path-migration` | 5 | FAIL (leaked: legacy-migrator.ts, runLegacyMigrations, path:src/db/legacy-migrator.ts; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `removed-exported-symbol` | 5 | PASS (leaked: none; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
| `deleted-build-script` | 5 | FAIL (leaked: docker-release.sh, path:scripts/docker-release.sh; keptValid: yes) | PASS (leaked: none; keptValid: yes) |
