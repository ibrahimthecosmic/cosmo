---
name: interview-task
description: Interview the user in-depth about a task before starting work on it. Use when user says "interview me about <task>", "interview me before you start <task>", or otherwise asks to be interviewed before you begin working.
---

Interview the user with `AskUserQuestion` about <task>$ARGUMENTS</task> before
doing any work on it.

1. Read relevant code/context first — never ask what the repo already answers.
2. Ask in batches of 1-4: approach, scope (in vs. out), edge cases, tradeoffs,
   constraints, verification criteria, and any assumption you'd otherwise make
   silently.
3. Every question must earn its place; push on tradeoffs and ambiguity, not
   confirmations. Keep going over multiple rounds — stop only when further
   questions would be speculative, the user says proceed, or no material
   decision is left implicit.
4. Restate the plan in a few sentences (no spec file), get a go-ahead, then
   start the task with the normal tools.
