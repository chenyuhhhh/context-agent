# Let the Orchestrator route with policy enforcement

The Orchestrator will decide when to invoke Research or Execution Agents, and users may explicitly request either route. No additional routing model will be added; deterministic policy code only rejects actions that violate direct-operation budgets or security boundaries, preserving semantic judgment in the strongest model without adding routing cost and failure modes.
