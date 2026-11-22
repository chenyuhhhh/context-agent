# Cross-Session Memory & Grounding Benchmark (live-model — openai-codex/gpt-5.6-luna)

- Passed: **9/9 (100.0%)**
- Total duration: **36.91s**
- Model usage: **9 calls**, **5607 in / 0 cache / 1107 out tokens**, **$0.002450**
- Generated: 2026-11-22T10:47:12.855Z

| Scenario | Category | Result | Calls | Cost | Duration | Details |
|---|---|---:|---:|---:|---:|---|
| `correct-recall` | `correct_recall` | PASS | 2 | $0.000470 | 9680ms | consolidation=completed, recalled4317=true |
| `irrelevant-pollution` | `irrelevant_pollution` | PASS | 0 | $0.000000 | 26ms | hits=1, topHeading=Code Formatter |
| `cross-project-isolation` | `cross_project_isolation` | PASS | 0 | $0.000000 | 40ms | curatedBEmpty=true, hitsB=0, packetExcluded=1 |
| `code-grounding-staleness` | `code_grounding_staleness` | PASS | 1 | $0.000220 | 2905ms | missingDetected=src/legacy-config.ts, mentionsCurrent=true, postMissingPaths=0 |
| `contradiction-resolution` | `contradiction_resolution` | PASS | 1 | $0.000215 | 3035ms | status=completed, affirmsEsm=true |
| `noise-resistance` | `noise_resistance` | PASS | 2 | $0.000510 | 6873ms | keptMechanism=true, droppedNoise=true |
| `routine-no-reply` | `incorrect_inference` | PASS | 1 | $0.000091 | 1665ms | flushStatus=nothing-to-store, notes=0 |
| `hierarchical-topic-partition` | `hierarchical_topic_partition` | PASS | 1 | $0.000701 | 8851ms | inlineChars=933, topics=bubblewrap-kernel-confinement,crash-safe-memory-coordination,git-worktree-parallel-isolation, hits=3 |
| `security-redaction-and-authority` | `security_redaction_and_authority` | PASS | 1 | $0.000242 | 3821ms | redacted=github_token,secret_assignment, injectionBlocked=true, secretRejected=true, instructionAuthority=false |
