# Keep user rules verbatim and give them instruction authority

Status: accepted

A standing rule the user stated in one session often did not reach the next as a rule. Flush and consolidation each rewrite it, so "must start with `px_`" could become "the project uses a prefix" or move to a topic page nobody opens. Memory also carries no instruction authority, which is right for what a model wrote and wrong for what the user said.

User rules now live in their own file, `RULES.md`, one for the workspace and one global. The user adds them with `/memory rules add` or by editing the file, and later sessions receive them with instruction authority.

Rules can also be collected automatically, which is opt-in (`--collect-user-rules`). A memory model reads what the user typed and picks sentences, but it only points at them: the harness finds the quote in the typed text, takes the whole sentence or list item around it, and stores that. Only this text gets instruction authority. The model's own words never can, and `memory` still cannot carry authority. Typed text comes from Pi's `input` event, without extension input, file blocks, code fences, quotations or anything over 4,000 characters. Statements limited to the current session or task are refused, also when only their heading or lead-in says so.

Collected rules are announced at the next interactive start rather than confirmed one by one. Asking for each would leave most of them unanswered, and print mode cannot ask at all. The model writes to the workspace file only; a global rule takes `/memory rules add --global`. Rules do not need `/trust project`, because they come from the user and not from the repository. They cannot relax the sandbox or tool policy, which are enforced in code.

Collection was first on by default. We then ran the prompt against a real model (`gpt-6-luna`, `scripts/user-rules-eval.mjs`), with limits set beforehand: a wrong rule saved in at most 5% of runs, and no session with a wrong rule in two of three runs. The first prompt saved product requirements such as "every delete must ask for confirmation". Saying that a rule is about how the agent works fixed those, but on 24 held-out sessions 4 of 72 runs (5.6%) still saved a wrong rule, in two sessions repeatedly. Every expected rule was saved, and no pasted injection or credential was. What remains reads like a lasting rule on its own, such as "indent with two spaces" said about one file, or a reviewer's comments the user pasted. We do not expect wording to settle those, and a wrong pick would steer every later session, so collection is off by default. The sessions and labels were written by us for one model, not taken from real use.

A collected sentence can carry a one-off request along with the rule, because cutting it could drop a condition or a "not". The notice above the rules tells the agent to treat such a request as done. Whether that works has not been measured.

Injecting saved rules stays on by default, since the user put them there. What we can claim is that rules are kept verbatim and injected with authority. We cannot claim that agents follow them more often. Evaluation arms keep both off so that recorded results stay comparable. `--no-user-rules` turns both off.

With collection on, a short plain-text paste cannot be told apart from typing, so an instruction hidden in one could be saved and then persist. The announcement and `/memory rules drop` are the remedy, not a prevention. The file itself is protected from the agent's shell only under the `bwrap` sandbox; in guarded mode a command could write a rule that the user never said. Input that has not been processed when the process is killed is lost.

This amends ADR-0014 and ADR-0032, which gave instruction authority only to the current request and a trusted project's instruction file.
