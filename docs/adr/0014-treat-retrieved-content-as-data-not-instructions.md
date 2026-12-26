# Treat retrieved content as data, not instructions

Only current user input and trusted project instruction sources have instruction authority. Code, ordinary documentation, memory, notes, archives, and retrieved results are delimited and attributed as data that cannot override role, tool, or security policy; bulk indexing additionally honors ignore rules and hard-excludes credentials, private keys, binary or oversized files, dependencies, and build output. This source-based boundary is preferred to adding an unreliable prompt-injection classifier.

Amended by ADR-0038: rules stored in the user's own words also carry instruction authority.
