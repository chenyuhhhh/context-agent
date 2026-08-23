# build-cython-ext coordination analysis

Experiment: `full`, seed `1592598566`, post-profile-split Shadow semantics.

## Outcome

- External verifier: **1.0**, 11/11 tests passed.
- Infrastructure failures: 0.
- Agent execution: 10m 51s; full trial: 13m 53s.
- Usage: 56 model calls, 15 Main tool calls, $1.974964.

## Role coordination

| Role | Calls | Cost | Result |
|---|---:|---:|---|
| Orchestrator | 9 | $1.106373 | Completed and independently verified the installation |
| Execution | 35 | $0.756761 | One completed run; performed the implementation |
| Research | 9 | $0.006841 | One blocked run |
| Completion Shadow | 3 | $0.104989 | Timed out after 45s |

Execution was scheduled first with a bounded end-to-end mutation and validation assignment. That was appropriate and produced a verifier-passing environment. Because the typed Execution result exposed no measured changed files and marked submitted validation references unavailable, the Orchestrator did not trust the prose alone: it performed independent import, native-extension, README, repository-test, diff, and focused Cython/Python comparison checks. This acceptance behavior was appropriate.

Research scheduling was not appropriate. The assignment primarily requested process-dependent observations (`git`, Python imports, metadata, snippet execution, and pytest), while the Research contract intentionally has no process tool. Research correctly failed closed as `blocked`, but spent 54.5s and 9 calls doing so. The Orchestrator then performed the same checks directly. Future orchestration should reserve Research for source/document inspection and use Orchestrator read-only process checks or Execution for runtime validation.

## Shadow behavior

Evidence scheduling operated as configured over seven eligible tool-bearing turns:

- Effective probability per turn: 0.1 (`heartbeat=1/3`, activation=0.3).
- Activations: 0.
- One heartbeat hit followed by an activation miss; six heartbeat rolls missed.
- Probability of zero activations over seven independent eligible turns is about 47.8%, so this is normal rather than a scheduler failure.

This trial therefore provides no evidence about Evidence Shadow advisory quality.

Completion Shadow started asynchronously after the first Main settlement. It respected the reduced interaction budget (3 calls rather than the previous 6), but still reached the 45s deadline before submitting a valid typed report:

- Verdict: `unavailable`
- Reason: `timed_out`
- Calls: 3
- Cost: $0.104989
- Effect: one advisory follow-up turn, no reopen, no task-state change

The inspection bound reduced cost and calls, but did **not** make the Completion Shadow useful under the current GPT-5.6-sol latency. A later experiment should compare either a 60s benchmark timeout or a one-inspection completion policy; changing either parameter creates a new experiment configuration.

## Assessment

- Orchestrator ↔ Execution: normal and successful.
- Orchestrator acceptance/verification: strong; it compensated for weak typed measurement metadata.
- Research role boundary: enforced correctly, but dispatch decision was wasteful.
- Evidence Shadow scheduler: normal; advisory value unobserved due to seeded misses.
- Completion Shadow: non-disruptive but still unavailable, so its useful effect was not demonstrated.
