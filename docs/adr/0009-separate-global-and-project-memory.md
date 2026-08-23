# Separate global and project memory

Long-term memory will use a global namespace for stable user preferences and a project namespace for project facts, constraints, and decisions. Explicit user requests may be admitted directly; otherwise the Orchestrator creates candidates, auto-promotes only project facts supported by current evidence, and asks before admitting inferred preferences or decisions. Source changes mark memories stale, replacements preserve supersession links, and neither stale nor superseded memory enters context by default.
