# Serialize project mutations across processes

A heartbeat-backed Execution Lease keyed by Project Identity allows only one Execution Agent or direct Orchestrator mutation across product processes, while read-only work remains concurrent. External editor changes invalidate indexes and packets; changes observed during a delegated run mark its diff attribution as ambiguous instead of being overwritten or claimed by the agent.
