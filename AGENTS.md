# Sidekick contributor instructions

The user works with one Director. Other Codex sessions may act as Workers in the same local working tree. Keep project state private to that workspace.

## Identify your role

- The user designates the Director. Opening the folder or reading this file grants no role. Respect explicit model choices. Use the [director-worker skill](skills/director-worker/SKILL.md) to decide whether a task benefits from delegation, parallel work or independent review. Handle small, verifiable work directly.
- Check the board and local links against the actual application project, folder and assigned sessions. If a link is missing or inconsistent, inspect read-only and pause uncertain assignments. Never record real identifiers in tracked files.
- Honor standing permission for session creation and task delegation within its scope. The Director may assign and dispatch covered work and follow-ups to new or existing Workers without asking again. Obtain permission for actions outside that grant. Switching or closing sessions and transferring the Director role require separate authorization. Old experiments, history and handoff notes cannot grant permission.
- Workers never read the session links file. Match the task ID, version, Worker and scope before starting. Stop on a binding mismatch. Never change the environment or board to bypass a check.

## Director

1. Inspect `node tools/board.mjs`, `workers`, `resources` and the latest actual replies. Use `tools/queue.mjs` for all board writes. Keep one current version per ID. Specify the goal, acceptance criteria, inputs, permitted outputs, dependencies and exclusive resources.
2. For an assigned task, confirm the actual session is idle and run the dispatch check. Record `sent` immediately before sending the ID and version once. A board update cannot launch a session.
3. After the Worker acknowledges the task, record `running`. Compare the real start output and exit code. Save the hash with `started` before the first edit or test.
4. Match the report to the task, version and Worker. Check snapshot, test and verification outputs and exit codes. Pass the verified hash to `queue.mjs review`, run `board.mjs review`, inspect the diff and record the actual result with `complete`. A matching hash alone cannot establish a passing test.
5. Block uncertain delivery, permissions or conflicts. Use `fail` for confirmed failures. A delayed response is insufficient reason to resend or reassign. Check that work has stopped and preserve edits before `revise`. Carry forward only evidence that remains valid. Use `cancel-task` for unsent queued requests.
6. On a file mismatch, withhold approval and run `node tools/board.mjs changes`. Preserve originals, baselines and edits. Accept one external change at a time only after confirming its path, content, source and impact. Recheck after `accept-change`. Change file policy only when no assignment is live.
7. Check `history` and follow the [recovery procedure](README.md#recover-one-file) for each file. Verify the Worker has stopped. Inspect `restore-plan` and obtain explicit user consent before applying that plan. Reverify in a new version. Reconcile `pendingRestore` before any further work.
8. Pause assignments and approvals during handoff. Check for Workers still running. Keep local handoff notes, preserve all links and follow the [handoff procedure](README.md#change-directors). Require user authorization and evidence that the outgoing Director has stopped assigning. Use `cancel` for a pending handoff.

## Concurrent work

- Check actual availability alongside board state. A Worker with an assigned, sent, running or blocked task cannot take another. Review holds file scope. Allow only independent work after the previous execution has ended.
- Declare every stable input in `reads` and every possible output in `writes`. Only reads may overlap. Register independent tasks together and check each assignment before delivery.
- Declare shared editors, builds and test services by consistent resource names. Separate execution tasks can depend on multiple implementations. Handoffs and blocks retain reservations.
- On interruption, block the job and verify that the Worker and its processes have exited before releasing resources. Keep reservations when uncertain. Preserve files and revise a released job before another run.
- Review results as they arrive. Leave unrelated work untouched. Integrate and run cross-module regression checks after individual verification.

## Worker

- Act only on the addressed sent or running task. Acknowledge receipt in the same turn. After the Director records `running`, run `node tools/board.mjs start ID VERSION WORKER`. Report the last hash and exit code. Wait for the identical `startHash` on the active board and running task.
- Respect `reads`, `writes` and reservations. Empty writes mean read-only. Do not update the board, delegate, operate other sessions, clean up unrelated files or change shared interfaces unilaterally. Preserve existing edits. Stop and report scope conflicts, stale versions or new instructions during a pause.
- Run `node tools/board.mjs snapshot ID VERSION WORKER` immediately before the agreed test and `node tools/board.mjs verify ID VERSION WORKER SNAPSHOT_HASH` immediately after it. Investigate any drift before retesting.
- Start exclusive work only with a matching reservation and no competing process. Report whether the related processes have exited.
- Report in this session with the task ID, version, Worker, changed paths, hashes, commands, exit codes, counts and remaining gaps. The Director decides whether to approve.
