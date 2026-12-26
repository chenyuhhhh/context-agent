# Keep user rules verbatim and give them instruction authority

Status: accepted

A standing rule the user stated in one session often did not reach the next as a rule. Flush and consolidation each rewrite it, so "must start with `px_`" could become "the project uses a prefix" or move to a topic page nobody opens. Memory also carries no instruction authority, which is right for what a model wrote and wrong for what the user said.

User rules now live in their own file, `RULES.md`, one for the workspace and one global. A memory model reads what the user typed and picks sentences, but it only points at them: the harness finds the quote in the typed text, takes the whole sentence or list item around it, and stores that. Only this text gets instruction authority. The model's own words never can, and `memory` still cannot carry authority. Typed text comes from Pi's `input` event, without extension input, file blocks, code fences, quotations or anything over 4,000 characters. Statements limited to the current session or task are refused, also when only their heading or lead-in says so.

Rules are collected without asking and announced at the next interactive start. Asking for each one would leave most of them unanswered, and print mode cannot ask at all. The model writes to the workspace file only; a global rule takes `/memory rules add --global`. Rules do not need `/trust project`, because they come from the user and not from the repository. They cannot relax the sandbox or tool policy, which are enforced in code.

This is on by default without a controlled comparison, an exception to the principle behind ADR-0036. We accept it because each rule is the user's own sentence, can be listed and removed, and costs one small call. What we can claim is that rules are kept verbatim and injected with authority. We cannot claim that agents follow them more often. Evaluation arms keep the feature off so that recorded results stay comparable. `--no-user-rules` turns it off.

A short plain-text paste cannot be told apart from typing, so an instruction hidden in one could be saved and then persist. The announcement and `/memory rules drop` are the remedy, not a prevention. The file itself is protected from the agent's shell only under the `bwrap` sandbox; in guarded mode a command could write a rule that the user never said. Input that has not been processed when the process is killed is lost.

This amends ADR-0014 and ADR-0032, which gave instruction authority only to the current request and a trusted project's instruction file.
