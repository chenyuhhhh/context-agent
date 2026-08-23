# Five-task coordination analysis

Experiment: `full`, seed `1592598566`, five fixed Terminal-Bench 2.1 pilot tasks after the Research-routing prompt change.

## Aggregate

- Success: **3/5 (60%)**
- Infrastructure failures: 0
- Cost: **$8.030908**
- Model calls: 148
- Main tool calls: 59
- Mean trial duration: 9m 10s

| Task | Reward | Duration | Calls | Cost |
|---|---:|---:|---:|---:|
| chess-best-move | 1 | 8m19s | 15 | $0.354631 |
| configure-git-webserver | 0 | 10m41s | 37 | $0.905429 |
| fix-code-vulnerability | 0 | 12m04s | 55 | $5.299083 |
| log-summary-date-ranges | 1 | 5m08s | 12 | $0.646862 |
| polyglot-c-py | 1 | 9m41s | 29 | $0.824903 |

## Research routing

Across five tasks there was one Research run. It occurred in `fix-code-vulnerability` after the Main had initially settled and two Shadow advisories had triggered a follow-up. The Research run returned `blocked` after 30.1s, 6 calls, and $0.007663. The print artifact does not retain the post-settlement tool arguments, so the exact mixed assignment cannot be reconstructed from this trial. The stronger guidance eliminated Research dispatch in the other four tasks but did not eliminate the class of error completely.

## Capability failures

### configure-git-webserver

The first Execution run configured Git/Nginx and deliberately restored the validation repository and document root to an empty state. A second independent Execution run was blocked by Guarded path policy when accessing `/git/server` and `/var/www/git-deploy`. The external verifier later created the requested `user`, attempted the expected SSH clone/push flow, and received HTTP 404. The setup required an additional `usermod -aG gitdeploy user` action after user creation, so it did not satisfy the required ready-to-use final state.

### fix-code-vulnerability

The target verifier checks all passed (6/6), but the task also requires the original repository suite to pass. The final verifier observed 366 passed and one multipart regression, so reward was correctly 0. Before initial settlement, two completed Execution runs each reported 367 passed. Evidence and Completion Shadow then both reported one issue, causing a post-settlement follow-up; that path included one blocked Research run and a third Execution run that was terminated at the agent deadline after tool activity. The available artifacts do not preserve the final diff, so causation cannot be proven, but the regression appeared after this remediation sequence.

## Coordination totals

- Execution runs: 9 total — 7 completed, 1 blocked, 1 terminated.
- Research runs: 1 blocked.
- Completion Shadow: 1 pass, 2 issues, 2 unavailable.
- Evidence Shadow: 1 issues activation; all other eligible rolls missed.

A separate reproducibility issue is visible: every task uses project `/app`, runtime task ID `task-1`, and the same seed, so checkpoint random samples are identical across tasks. Task identity is not currently part of the deterministic Shadow sampling key. This should be fixed in a later Shadow-focused change, but was not changed during this run.
