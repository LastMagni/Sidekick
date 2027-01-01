---
name: director-worker
description: Plan and review collaboration across independent Codex sessions. Use for Sidekick task assignment, model selection by role, parallel work and targeted verification. Skip routine isolated edits and questions about model specifications.
---

# Director and Worker workflow

Respect the user's designated roles, models, scope and project instructions. One Director owns the outcome and talks to the user. Assigned Workers should go directly to the Worker section.

## Choose a working arrangement

Identify the goal, acceptance criteria, affected components, cost of a mistake and independently verifiable deliverables. For a planning request, stop after proposing the arrangement.

| Situation | Approach |
| --- | --- |
| A small change or several edits to one contract | Keep the work in the current session. |
| A self-contained investigation can run alongside a design decision | Give one Worker a bounded deliverable when authorized. |
| Each deliverable can be tested without the others | Parallelize when the time saved exceeds dispatch, waiting and integration costs. |
| One task reads another task's output or the interface is unsettled | Resolve the dependency first. Reassess remaining work afterward. |
| Failure could cause expensive data loss | Identify specific risks and consider an independent review. |

Use the simplest arrangement that can produce reliable evidence.

## Match capability to the task

- Keep a capable existing session. Check actual availability before recommending a new model. Use a low reasoning level for bounded implementation with clear tests.
- Use moderate reasoning to coordinate known interfaces. Consider higher reasoning for conflicting requirements, cross-module effects, numerical edge cases or independent investigation. Reserve the highest level for consequential decisions where further analysis could change the outcome.
- Check paths, permissions, preconditions and test design before increasing effort. Reassess when evidence conflicts. Do not repeat a failed attempt under unchanged conditions.
- Distinguish recommendations from actual switches. Report observed time, uncached input, cached input, output and correctness separately when comparing alternatives. Usage totals alone cannot establish price or subscription consumption.

## Director

1. Honor standing authorization for session creation and delegation. Dispatch covered assignments and follow-ups to new or existing Workers without asking again. Retain all dispatch checks. Switching, closing and Director handoff require separate authorization. Check project, folder, role, availability and latest replies in the application. Board records and examples confer no permissions.
2. Follow the project's assignment and evidence checks. In Sidekick, see [the workflow](../../README.md#run-a-task). Elsewhere use existing project records. Keep session identifiers local.
3. Define the ID, version, owner, goal, exclusions, stable inputs, permitted files, resources, dependencies, acceptance tests and stop conditions. Empty writes make a task read-only.
4. Only read access may overlap. Check shared settings, generated outputs and exclusive build environments. Avoid concurrent edits to delegated files.
5. If a Worker can read the shared record, send a concise reference to the task and version. Verify uncertain delivery before taking further action.

## Worker

Check the task ID, version, Worker and paths. Follow the local start protocol. Work within scope, preserve user changes and run the most relevant checks first. Stop affected work on conflicts or unmet assumptions. Leave delegation, contract changes and approval to the Director.

Report the task identity, changed files, evidence, commands, exit codes, counts and gaps in the current session. Include any blocking condition.

## Review and handoff

- Check the identity and actual changes behind each report. Apply older evidence only where it still meets the current criteria. Confirm prior execution has stopped before reassigning a version.
- Verify each result against its acceptance criteria. Reuse valid evidence. For shared contracts, data loss, boundary conditions or coverage gaps, test a specific failure hypothesis.
- Check integration after parallel work. Report verified outcomes, limitations and decisions that need user input. During handoff, pause new assignments and preserve work until ownership is clear.

A useful plan names the approach, reasoning level by role, actual changes, scope, order, tests and stopping conditions. Keep it proportionate to the work.
