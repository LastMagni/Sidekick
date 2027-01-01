# Sidekick

**Coordinate independent Codex sessions in one Git working tree.**

Sidekick is a local Node.js CLI for projects where several sessions share the same files, editor or test server. One **Director** talks to the user, assigns work and checks results. Each **Worker** gets a versioned task with a defined scope and acceptance criteria.

Suppose two Workers can implement separate modules, but both need the same running editor for integration tests. Sidekick can assign the implementations together, wait for both approvals, then reserve the editor for one test run at a time. If the Director changes midway, the next session can see who holds the editor, which files were in scope and what still needs verification.

| Question | What Sidekick records or checks |
| --- | --- |
| Can these tasks run together? | Dependencies, Worker availability, read/write conflicts and named resources |
| Did the tested files change? | SHA-256 checks before work, around tests and at review and approval |
| Where did the previous Director stop? | Version history, transition reasons, pending work and handoff state |
| Can one bad edit be undone? | Assignment-time bytes, a path-specific recovery plan and a local archive of the displaced file |

Sidekick uses the filesystem and Git CLI. It has no npm dependencies or background service. The Director sends messages through the host application and checks real test output. Updating a file or promoting a task never launches another session.

[Quick start](#quick-start) · [Workflow](#run-a-task) · [Build resources](#share-build-and-test-resources) · [Recovery](#recover-one-file) · [Handoffs](#change-directors) · [Reference](#project-map)

## Quick start

Use Node.js 22.19 or later. Git is needed for repository checkpoints and the full test suite. Sidekick also works in a directory without Git.

### Install once

Run this from a trusted Sidekick checkout. npm installs the local package and provides the `sidekick` command on your PATH. It uses no runtime dependencies.

```sh
npm install --global --install-links --ignore-scripts --no-audit --no-fund .
sidekick --version
sidekick --help
sidekick presets
```

You can also run `node /path/to/Sidekick/tools/sidekick.mjs` in place of `sidekick` without installing anything. In the source checkout, the original `node tools/board.mjs` and `node tools/queue.mjs` entry points continue to target that checkout.

### Initialize a project

Run these commands **from the target project root**. Preview the proposed changes first. Your project keeps its tools, instructions, dependencies and documentation.

```sh
sidekick init --dry-run --preset python
sidekick init --preset python
sidekick board
sidekick board workers
sidekick board resources
sidekick board git-status
```

A fresh board prints `Director D1 | active`. For a different initial alias, pass `--director Lead` at setup. The CLI never searches parent folders. To select a project from another directory, put `--project` before the command. Use the same root for all sessions on that board.

```sh
sidekick --project "../sample project" init --dry-run --preset node --preset rust
sidekick --project "../sample project" init --preset node --preset rust
sidekick --project "../sample project" board history
```

Initialization creates a local board, a policy file and the private `.ai/local/` directory. It adds missing privacy rules to the project’s `.gitignore` when needed, preserving existing text. No sessions are created or linked. No source files, dependencies, Git settings, hooks or commits are installed into the project.

- A repeated setup with the same settings has no changes to apply. Running `init` with no options keeps an existing valid policy and Director. Explicit conflicting settings, unfinished tasks, pending recoveries and interrupted saves require review.
- Setup refuses to overwrite a board, replace session links, initialize over orphaned local recovery data or hide tracked files with a new configurable exclusion. Resolve conflicts before retrying. Review tracked runtime data separately. Ignore rules do not remove files from Git history.
- The JSON preview shows the selected project, planned changes and proposed policy. It does not write files or test your ability to write them. If a save is interrupted, preserve existing files, inspect locks and run the preview again.

### Choose a scan preset

All presets retain the [default scan rules](#configure-scan-scope). With no `--preset`, setup uses `generic`. Combine presets by repeating the option. Names are explicit so a mixed project can choose its own scope.

| Preset | Additional exclusions | Examples that remain in scope |
| --- | --- | --- |
| `generic` | None | Project source and tests |
| `python` | Virtual environments, test and tool caches, local package metadata | Python source and project manifests |
| `node` | Framework build caches, browser test reports and test results | Source, lockfiles and public assets |
| `rust` | Root `target/` | Crates, manifests and lockfiles |
| `unity` | Editor caches, temporary files, IDE output, local settings, builds and captures | `Assets/`, `.meta` files, `Packages/` and `ProjectSettings/` |
| `media` | Render and voice caches, `renders/` and `outputs/` | Original media, timelines and `public/` |

Run `sidekick presets` for the static lists. Setup expands existing root-level Python `.egg-info` directories and Unity `.csproj`, `.sln` and `.slnx` files to literal names. The saved policy remains stable when Sidekick is updated. Review any new generated paths manually between assignments.

```sh
sidekick init --dry-run --preset media --preset node --exclude scratch --include outputs/approved
sidekick init --dry-run --preset unity --include Game.csproj
```

Repeat `--exclude` and `--include` for more project-relative paths. An include can keep a preset path or a child within it. Protected paths always stay excluded. Check your source directories carefully, especially untracked files. Excluded outputs cannot be verified by the board. Keep deliverables in scope when their bytes are part of the acceptance criteria.

### Verify the tools

From the Sidekick source checkout, run `npm test` or `node --test --experimental-test-isolation=none`. Read-only status checks and tests need no live Codex sessions. The tests use synthetic session links and disposable folders, including temporary Git repositories.

### Connect live sessions

1. Ask the user to designate a Director and authorize the intended Workers. Verify the actual project, working folder and sessions in the application. For small, well-defined work the Director can work directly.
2. Create `.ai/local/sessions.json` locally. Replace every placeholder below with a verified value. The board's Director alias must match the selected entry. Only register Workers you intend to use.
3. Run Director commands from the linked session. The CLI checks its host-provided `CODEX_THREAD_ID`. It rejects missing, duplicate or mismatched links. Keep the host environment intact.

```json
{
  "projectId": "<local project>",
  "directors": { "D1": "<director session>" },
  "workers": { "A": "<first worker>", "B": "<second worker>" }
}
```

**Keep runtime data private.** Git ignores the live board, local links, recovery copies, locks, temporary saves and root handoff notes. The [empty board template](.ai/board.example.json) illustrates the starting state. Review the [file policy](.ai/file-policy.json) before sharing it with a team. Keep credentials, personal details and raw logs out of task descriptions, resource names and results. Anyone with local access to recovery copies may be able to read previous file contents.

These checks guard against mistakes in a shared workspace. Anyone who can edit the environment or local files can influence them. The Director still verifies authorization, identity in the host application and process completion.

## Run a task

### 1. Register the work

The Director uses `sidekick queue` for changes and `sidekick board` for inspection. The following PowerShell 7.3+ example gives two Workers sequential tasks on the same file. Adapt the examples to your workspace. The queue accepts either one object or an array.

```powershell
$requests = @'
[
  {
    "id": "T100", "version": 1, "worker": "A",
    "writes": ["test/example.test.mjs"],
    "goal": "Cover the standard input case",
    "acceptance": "Check the returned value in a passing test"
  },
  {
    "id": "T101", "version": 1, "worker": "B",
    "dependsOn": ["T100"], "writes": ["test/example.test.mjs"],
    "goal": "Cover empty input",
    "acceptance": "Keep the first case passing and verify empty input"
  }
]
'@
sidekick queue enqueue D1 $requests
sidekick board workers
```

On an idle board with both Workers linked, T100 becomes `assigned` and T101 remains `queued`. The CLI manages states, proofs, results and reasons. Supply project-relative file paths. Empty `writes` means read-only. List every input that must remain stable in `reads`.

- **Dependencies.** Each ID in `dependsOn` resolves to its latest version. It must reach `done` before promotion. References can point forward in the batch. The queue rejects missing, duplicate, circular and self references. Declare a dependency even if an earlier output already exists.
- **Scheduling.** A task waiting for a prerequisite or a missing input cannot reserve a Worker, file or resource. Other conflicting requests retain queue order. When a link disappears during a wait, prior approvals stand. Restore the verified link and run `sidekick queue promote D1`.
- **Parallel work.** Overlapping reads are safe. A write conflicts with any other read or write on the same normalized path. Sidekick cannot discover undeclared inputs. Register both independent tasks and check both assignments before dispatch. Review each result when it arrives and run integration checks after both pass.

| State | Worker capacity | Files and exclusive resources |
| --- | --- | --- |
| `queued` | Waits for eligibility | No active reservation |
| `assigned`, `sent`, `running`, `blocked` | Occupied | Held until completion or an explicit recovery step |
| `review` | Independent work possible after confirmed exit | Held |
| `done`, `cancelled` | Free | Released |

Blocking a review leaves an independent assignment already in progress intact. Further assignments to that Worker wait.

### 2. Dispatch and verify

```text
queued → assigned → sent → running → review → done
                       start → snapshot → test → verify
```

Check the task ID, version, Worker, actual output and exit code at each step. A rejected check exits with code 1. In this example, `$startHash`, `$before` and `$verifiedHash` stand for the final 64 hexadecimal characters from the Worker's respective checks. Use the actual values from that turn.

| Who and when | Command |
| --- | --- |
| Director checks the assignment | `sidekick board dispatch D1 T100 1 A` |
| Director records delivery intent immediately before sending once | `sidekick queue sent D1 T100 1 A` |
| Director receives acknowledgement | `sidekick queue running D1 T100 1 A` |
| Worker reports the start hash | `sidekick board start T100 1 A` |
| Director checks and records that hash | `sidekick queue started D1 T100 1 A $startHash` |
| Worker confirms the matching start hash, makes the edit and takes a snapshot | `sidekick board snapshot T100 1 A` |
| Worker runs the agreed test and records the result | `node --test --experimental-test-isolation=none test/example.test.mjs` |
| Worker checks the snapshot immediately afterward | `sidekick board verify T100 1 A $before` |
| Director checks the report and proof | `sidekick queue review D1 T100 1 A $verifiedHash` |
| Director inspects the files and evidence | `sidekick board review D1 T100 1 A` |
| Director records the observed result if all checks pass | `sidekick queue complete D1 T100 1 A 'Standard input test passed, 1 test, exit 0'` |

The Worker waits for an active board, a running task and the matching `startHash` before editing or testing. Each assignment has a fresh `workerBinding`. Workers verify it against their own session without opening the links file. A handoff preserves the binding. Completion clears it. If a link changes, pause progress and verify the original session before restoring the link or revising the task.

Completing T100 records its result and can assign T101 in the same save. Check the next session and its inputs before a new dispatch. **A matching proof establishes file consistency.** The Director must still check the test command, exit code, counts and diff.

### 3. Handle interruptions and revisions

- **Uncertain delivery.** Run `sidekick queue block D1 T100 1 A 'Checking delivery'`. Check the host application. Avoid resending on a timeout. After resolving the issue, `sidekick queue unblock D1 T100 1 A` returns to the prior state where permitted.
- **Confirmed failure.** Record the reason with `sidekick queue fail D1 T100 1 A 'One assertion failed, exit 1'`. Check whether the Worker has stopped. A failed command alone cannot establish that.
- **Changed requirements.** For a queued, reviewed or blocked task, preserve work and confirm any previous execution has ended. Run `sidekick queue revise D1 T100 1 A $newRequest 'Add boundary coverage'`. Pass the complete next request with the same ID, version incremented by one, owner, scope, dependencies, resources, goal and acceptance criteria. Queue position is preserved and proofs are renewed. Without a reason, the previous block reason or null is recorded.
- **Cancellation.** Only an unsent queued request can be cancelled with `sidekick queue cancel-task D1 T101 1 B 'Requirement withdrawn'`. Dependents keep waiting until revised or cancelled. The separate `cancel` command concerns handoffs.

Enqueueing, revising, cancelling a queued task, completing work and releasing resources all trigger a scheduling pass. After supplying a missing input, run `promote` to reevaluate the queue.

## Inspect task history

```sh
sidekick board history T100
sidekick board history T100 1
sidekick board history --directors
sidekick board history
```

The board retains one current version per task. Each successful update appends an event with its order, UTC time, Director and relevant transitions, proofs and results. A revision preserves the previous scope, owner, goal and acceptance criteria. A completion and the assignments it unlocks share one event. The Director filter shows pauses, takeovers, resumptions and cancellations. Rejected commands leave the board unchanged. Older boards may lack earlier events or checkpoints.

## Share build and test resources

Give every exclusive editor, build directory or test service a stable project-wide name. These tasks can implement two modules concurrently and then serialize access to one editor.

```json
[
  {"id":"T201","version":1,"worker":"A","writes":["src/a.cs"],"goal":"Implement A","acceptance":"Unit tests pass"},
  {"id":"T202","version":1,"worker":"B","writes":["src/b.cs"],"goal":"Implement B","acceptance":"Unit tests pass"},
  {"id":"T203","version":1,"worker":"A","dependsOn":["T201","T202"],"reads":["src/a.cs","src/b.cs"],"writes":[],"resources":["editor:main","build:win"],"goal":"Build","acceptance":"Exit code 0"},
  {"id":"T204","version":1,"worker":"B","dependsOn":["T201","T202"],"reads":["src/a.cs","src/b.cs"],"writes":[],"resources":["editor:main","test:play"],"goal":"Run integration tests","acceptance":"All cases pass"}
]
```

Use 1–64 characters starting with a letter or digit. Subsequent characters may include letters, combining marks, digits, periods, underscores, colons and hyphens. Names ignore case and Unicode composition. Duplicate names are rejected. An omitted or empty array requests no exclusive resource.

The queue acquires all resources together with the Worker and file scope. Reservations persist through review, blocking and handoff. Completion releases them and promotes eligible requests. Declare resources on implementation jobs too if they require exclusive access. Decide separately where generated files can be written and which paths are scanned. Sidekick coordinates declared reservations on one board. External processes can still start independently.

### Release a resource after interruption

1. Block uncertain execution or use `fail` for a confirmed failure. Resolve any outstanding lock or pending file recovery first.
2. Verify the Worker, editor, build process, test runner and relevant child processes have stopped. Keep reservations if uncertain. Neither elapsed time nor a handoff releases them.
3. After verification, the Director can record the reason and release the reservation. The flag records the Director's confirmation. It cannot stop a process.

```sh
sidekick queue release-resources D1 T203 1 A --stopped "Worker and build subprocesses have exited"
sidekick board resources
sidekick board history T203 1
```

The task stays blocked and its files remain protected. Register a new version with `revise`, including all required resources, and verify again. Tasks blocked from sent or running with resources held require this exit check before revision.

## Check file changes

At the first assignment, Sidekick reads eligible regular files, including untracked files, into a shared SHA-256 baseline. It removes the baseline after the last assignment ends.

- Before `started`, even declared outputs must match the baseline. New files must still be absent. After confirmation, only the running task's declared outputs may change. A path in both lists counts as an output.
- Proofs bind the task, version, Worker, goal, criteria, dependencies, scope and file state. Creation and deletion are distinct. Other authorized work and handoffs can proceed independently. If the tested state drifts, investigate and repeat the test with fresh proofs.
- Entering review records the verified hash and updates only that task's outputs. Review and completion check again. Blocking confirmed work pins its current outputs separately in `heldHashes`. Other changes still require review.
- Checks compare specific points in time. They cannot identify the author of an edit or detect a change reverted between checks. Finish live tasks before upgrading the tools.

### Keep an unrelated user edit

Run `sidekick board changes`. A violation returns exit code 1. An out-of-scope edit includes its path, before and after hashes, and a token. Missing files appear as `absent`. Inspect the actual change, its source and its effect on live work. If it should be kept, use the specific 64-character token for that path.

```powershell
sidekick queue accept-change D1 'notes/design.md' $token 'Reviewed independent design notes'
sidekick board changes
```

This updates one baseline entry and records the path, hashes, Director, reason and time. It leaves the file untouched. Active inputs, outputs, reviewed files and held files are ineligible. A stale token requires fresh inspection. Unblocking and approving remain separate actions.

### Configure scan scope

The optional [file policy](.ai/file-policy.json) excludes root-level `build`, `dist` and `coverage` by default. Nested paths such as `src/build/config.js` are scanned. The most specific project-relative rule wins.

```json
{
  "exclude": ["Library", "Temp", "out/generated"],
  "include": ["build/scripts", "out/generated/schema.json"]
}
```

- Path comparison normalizes separators, case and Unicode. Absolute paths, parent traversal, wildcards and duplicate or conflicting rules are invalid. Scans stop on links or normalized path collisions.
- Protected locations always stay excluded. These include `.ai`, `.git`, `.codex`, `.agents`, `node_modules`, `.cache`, `__pycache__`, root `HANDOFF.md`, `.env`, `.env.*` and `*.log`. Excluded files cannot be task inputs or outputs. Scan policy and Git ignore rules serve separate purposes.
- Change policy only with no live assignment. The board pins the policy bytes through `filePolicyHash` when present. Adding, editing or removing the policy during work blocks checks and approval. Preserve the edit and restore the assignment-time policy. Policy drift cannot be accepted with `accept-change`.

### Measure a large workspace

From the Sidekick checkout, run `node bench/workspace.mjs` to compare full scans, queue inspection, verification and holding one output. It creates temporary workspaces of 256, 4,096 and 12,288 small files and 128 files of 2 MiB each. Allow about 256 MiB of temporary space. Each result reports the median of five samples after one warm-up. Setup, cleanup, CLI startup, Git queries and board saves are outside the timing window.

Full checks reread eligible bytes, including when file size and modification time match. Within a check the scanner reuses one path index. It retains no cross-command hash cache. CLI scans use up to four available threads at 256 files, or at four or more files when a sample of up to eight estimates at least 192 MiB. Sampling affects concurrency only. A failed thread or policy change invalidates the scan. Synchronous APIs and recovery remain serial.

Worker and resource queries use file names to check waiting inputs. Blocking and failure capture only confirmed outputs. Later approval and reassignment still require full checks.

## Recover one file

At assignment, including promotion from the queue, Sidekick records a checkpoint with Git HEAD, branch, status counts, index state for outputs, file hashes and policy. It rechecks the Git baseline and stored originals at start confirmation. Check access with `sidekick board git-status`. If Git refuses access, run in the verified repository owner's environment without bypassing ownership checks or changing session identity. A repository without a commit has a null HEAD. Outside Git the summary is null and local file recovery still works.

**The original is the working file at assignment.** It may include unstaged changes, edits made after staging or an untracked file. An absent file is recorded as absent. Sidekick saves existing outputs by digest in `.ai/local/recovery/`. These local copies and quarantine files persist. A copy of the board alone cannot reconstruct them.

1. Match the ID, version, Worker and actual exit. Block or fail confirmed running or reviewed work. A completed task is eligible only with unchanged outputs, an idle board, no dependent work and no intervening assignment.
2. Inspect one path. The plan shows the current `before` and proposed `after` hashes, sizes and impact. A null `after` means the newly created file will be quarantined.

```sh
sidekick board history T100 1
sidekick queue restore-plan D1 T100 1 A test/example.test.mjs
```

3. Compare the current file and stored bytes. Recovery covers the **whole file**. Stop if authorship is unclear or a user's later changes are mixed in. Preserve all versions. Explain the exact impact and obtain explicit approval for that path.
4. Use the approved plan's 64-character token. The token pins the plan and `--approved` records consent. A changed board, file, HEAD, branch, index entry, policy or corrupted original requires another inspection.

```powershell
sidekick queue restore D1 T100 1 A test/example.test.mjs $token --approved 'User approved restoring this file to its assignment state'
sidekick board changes
sidekick board history T100 1
```

The displaced file moves to the local archive named in `restore.archive`. Sidekick restores the assignment bytes when present and leaves the index, commits and unrelated paths intact. Links, linked ancestors and hard-linked files are rejected. The task remains blocked and requires a new version and fresh evidence. Obtain a fresh plan for each additional path.

### Interrupted recovery

The board saves `pendingRestore` before moving files. Suspend assignments and verification. Resolve any stale lock first. Compare the target, hashes, original and archive, then run `sidekick queue finish-restore D1`. This reconciles the board without writing project files. It records completion when the result and archive match or cancellation when the target still matches its pre-recovery state.

If an intermediate state cannot be reconciled, preserve all evidence and prevent further writes. Determine the cause and obtain user approval before reconstructing the exact pre-recovery or approved final state. Recheck before continuing.

## Change Directors

1. With user authorization, the outgoing Director runs `sidekick queue pause D1 D2`. New assignments and approvals stop. Workers may continue running. Check their actual replies and uncommitted changes. For a simple pause use `pause D1` followed later by `resume D1`.
2. Update and reread local `HANDOFF.md`. Record the request, decisions, open questions, task versions, evidence gaps, restrictions and first action. Keep transcripts and credentials out.
3. The successor verifies the user's choice and the outgoing Director's pause, checks application state and adds the new alias without replacing existing links. Run `sidekick queue takeover D2 D1` in the new session. Confirm that ownership changed, tasks remain intact and the board is still paused. Resume with `sidekick queue resume D2`. Before takeover, `cancel D1 D2` withdraws the nomination and leaves the board paused.
4. When records are missing, reconcile the board with actual files and sessions. Hold paths with uncertain writers and report any remaining gaps. Rebuild links locally on a different machine.

### Recover an interrupted save

One writer holds `.ai/board.json.lock` through validation, scanning and replacement. It rereads the board, exclusively creates a temporary save and checks for intervening changes. Direct edits and cross-machine synchronization are outside this guarantee.

- Inspect `sidekick queue lock-info`. Confirm the owning process has exited. Time alone is insufficient. Check the latest reply, board and unfinished files.
- Only the current Director or the designated successor during a pause can run `sidekick queue recover D1 $owner` using the observed owner token. Recheck if it changes.
- The interrupted save is retained under `.ai/local/board-recovery-*.tmp`. Reconcile unapplied work manually and confirm message delivery separately.
- For a damaged owner token or a temporary file without a lock, suspend automatic recovery. Confirm all writers have stopped and preserve the board, temporary file and lock evidence.

## Project map

| Area | Files |
| --- | --- |
| Installation and setup | [CLI](tools/sidekick.mjs) · [Initializer](tools/init.mjs) · [Presets](tools/presets.mjs) |
| Workflow and role selection | [Agent instructions](AGENTS.md) · [Director and Worker skill](skills/director-worker/SKILL.md) |
| Inspection and scheduling | [Board](tools/board.mjs) · [Queue](tools/queue.mjs) · [Workers](tools/workers.mjs) |
| Local coordination | [Sessions](tools/session.mjs) · [Board lock](tools/board-lock.mjs) · [History](tools/history.mjs) |
| Workspace checks | [Files](tools/files.mjs) · [Scan policy](tools/file-policy.mjs) · [Hash worker](tools/hash-worker.mjs) |
| File recovery | [Checkpoints](tools/checkpoint.mjs) · [Restore](tools/restore.mjs) |
| Verification | [Tests](test/) · [Workspace benchmark](bench/workspace.mjs) |
