---
status: superseded by ADR-0028
---

# Gate non-trivial task completion

A task that uses an Execution Agent, spans multiple steps or files, or changes dependencies, security, permissions, or persistence cannot complete until its steps and acceptance evidence are satisfied, its changes and validation are recorded, and the completion Shadow returns an explicit pass verdict. New validation failures block completion, while unavailable checks and pre-existing failures are represented separately. Issues may trigger at most two review-and-remediation cycles; an unavailable reviewer retries once and then requires an interactive override, while headless execution remains blocked.
