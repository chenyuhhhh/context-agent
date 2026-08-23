# build-cython-ext Research routing regression

Experiment: `full`, seed `1592598566`, after strengthening Research capability routing.

## Outcome

- External verifier: **1.0**, 11/11 tests passed.
- Infrastructure failures: 0.
- Agent execution: 14m 23s; full trial: 17m 30s.
- Usage: 83 model calls, 25 Main tool calls, $4.223082.

## Research routing

- Research runs: **0**.
- Blocked Research runs: **0**.
- The previous invalid mixed runtime audit was not dispatched.
- Runtime/import/test verification remained with the Orchestrator or Execution.

The Orchestrator first delegated the end-to-end mutation/build/installation task to Execution. After its own static scan found remaining removed NumPy aliases, it correctly delegated a second mutation/rebuild/revalidation task to Execution rather than Research. This confirms the revised tool affordance and orchestration guidance worked in this trial.

## Cost and coordination caveat

The improved role routing did not reduce total work. Compared with the immediately preceding successful run, this trial used two Execution runs instead of one and performed broader NumPy compatibility hygiene:

- Cost: $1.974964 → $4.223082
- Model calls: 56 → 83
- Trial duration: 13m53s → 17m30s
- Research calls: 9 → 0

The additional cost came from the second Execution remediation cycle, not Research. The external result remained correct. One trial demonstrates that the specific Research misrouting disappeared; it does not establish a general scheduling-rate improvement.

## Incidental Shadow observation

Shadow behavior was not part of this regression target. Evidence activated once but timed out; Completion returned `pass` in 38.5s. No Shadow changed task state.
