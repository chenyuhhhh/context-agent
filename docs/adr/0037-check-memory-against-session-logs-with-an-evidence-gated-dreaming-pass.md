# Check memory against session logs with an evidence-gated dreaming pass

Consolidation only sees notes, so a note that was wrong when written stays wrong. We add an offline pass, dreaming, that reads the raw session logs and edits the topic pages. The logs also become searchable by the agent, the agent may take notes on its own judgment, and recent unmerged notes are carried into the next session. This follows Anthropic's "The components of agent memory".

The model chooses what to look up and what to change. The harness accepts an edit only if it quotes a user or tool entry exactly, and only if each number and code span it adds occurs in that evidence or in the replaced page. A fact may also carry the day of a quoted entry, so that memory can say when something was last seen. A day is checked as a whole, so its parts do not support other numbers. Assistant text and memory-tool output do not count as evidence, because either would let a wrong note confirm itself. The check covers values, not reasoning: a wrong conclusion in plain words can still pass.

The new layers live behind `--memory-mode dream`. Default and ledger behaviour stay pinned until a multi-session evaluation shows a gain, in line with ADR-0036. `/memory dream` is available in every mode because the user asks for it explicitly.

Consolidation also stops treating a missing topic page as a deletion. The model was given only the topic index, so any page it did not write again was erased. Pages are now offered whole within a budget. Only a page that was shown can be replaced or, by an explicit directive, deleted.
