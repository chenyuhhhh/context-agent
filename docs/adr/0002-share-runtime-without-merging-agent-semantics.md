# Share runtime without merging agent semantics

Delegated agents and Shadow Minds will share model resolution, session creation, tool policy, context construction, lifecycle control, and metrics infrastructure. Their scheduling semantics remain separate: delegated runs are synchronous work requested by the Orchestrator, while Shadow Minds activate autonomously and report asynchronously; this preserves independent review while avoiding duplicate infrastructure.
