---
name: interview-spec
description: Interview user in-depth to create a detailed spec. Use when user says "build a spec <arguments>" or "help me spec <arguments>"
---

Interview the user with `AskUserQuestion` before writing anything.

1. Read the arguments and relevant code/docs first — never ask what the repo
   already answers.
2. Ask in batches of 1-4: goals, scope boundaries, approach and tradeoffs, edge
   cases, data/API shape, constraints, success criteria.
3. Every question must earn its place; push on ambiguity and tradeoffs, not
   confirmations. Keep going over multiple rounds — stop only when further
   questions would be speculative, the user says stop, or no decision is left
   implicit.
4. Write the spec to a file (prefer `specs/`; ask if unclear): Overview, Goals /
   Non-goals, Approach, Decisions (with rationale), Edge cases, Out of scope.

<instructions>$ARGUMENTS</instructions>
