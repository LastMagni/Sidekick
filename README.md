# Sidekick

**Coordinate Codex sessions in one Git working tree.**

Sidekick is a local command-line tool and Codex skill for projects where several sessions share files, an editor or a test server. One **Director** breaks work into tasks and reviews results. Each **Worker** gets a versioned task with a file list and acceptance criteria.

Once you [install the CLI and skill](#install-once), try this request in a Codex project chat.

> Apply Sidekick to this project.

The skill locates the source folder, previews changes, adds collaboration rules alongside existing instructions and checks the result. You can use your own language or invoke `$sidekick` explicitly. If several repositories fit, specify the one you want. Ask for a preview to inspect the plan before writing files.

You can use the board immediately. [Connect sessions](#connect-live-sessions) when you are ready to delegate work. The Director checks permissions and sends each assignment through the host application. Setting up a board does not start other sessions.

## How it works

Suppose two Workers can implement separate modules, but both need the same editor for integration tests. They can write code in parallel, then take turns using the editor. If the Director changes, the next session can see which jobs passed review, which files were tested and who still holds the editor.

| Question | What Sidekick records or checks |
| --- | --- |
| Can these tasks run together? | Dependencies, Worker availability, read/write conflicts and named resources |
| Did the tested files change? | SHA-256 checks before work, around tests and at review and approval |
| Where did the previous Director stop? | Version history, transition reasons, pending work and handoff state |
| Can one bad edit be undone? | Assignment-time bytes, a path-specific recovery plan and a local archive of the displaced file |

Sidekick runs on Node.js and uses the local filesystem and Git CLI. It requires no background service or third-party npm dependencies.

[Quick start](#quick-start) · [Upgrade](#upgrade-from-020) · [Workflow](#run-a-task) · [Build resources](#share-build-and-test-resources) · [Recovery](#recover-one-file) · [Handoffs](#change-directors) · [Reference](#project-map) · [License](#license)

## Quick start

Use Node.js 22.19 or later. Git is needed for repository checkpoints and the full test suite. Sidekick also works in a directory without Git.

### Install once

From the root of a trusted Sidekick checkout, install the CLI and the Codex skill once per user. On Windows, use `npm.cmd` and `sidekick.cmd` if PowerShell blocks script shims.

```sh
npm install --global --install-links --ignore-scripts --no-audit --no-fund .
sidekick --version
sidekick install-skill --dry-run
sidekick install-skill
```

The [Sidekick skill](skills/sidekick/SKILL.md) installs under `$CODEX_HOME/skills/sidekick` (default `~/.codex/skills/sidekick`). A matching installation is a no-op. npm installation alone leaves Codex settings and skills untouched.

You can also use `node /path/to/Sidekick/tools/sidekick.mjs` in place of `sidekick` without a global installation. The original `node tools/board.mjs` and `node tools/queue.mjs` entry points target the checkout that contains them.

### Upgrade from 0.2.0

Finish active assignments first. Preserve the board, links, recovery copies and any local edits. Review the new source and repeat the npm install command above from the Sidekick checkout. Then run the following checks.

```sh
sidekick --version
sidekick install-skill --update --dry-run
sidekick install-skill --update
```

Version 0.3.0 recognizes the original 0.2.0 skill under either LF or CRLF line endings. The update stops if it finds a customized or linked file. Compare custom instructions with the [bundled skill](skills/sidekick/SKILL.md) before merging them. Keep existing boards and file policies in place. Check older aliases against the [connection rules](#connect-live-sessions) before resuming work.

This release adds standard input for task JSON, an explicit way to link a successor during a pause, and checkpoint checks at review and approval. A failed review now requires a new version. The queue rejects unknown task fields, ambiguous file scopes and private state tracked by Git.

### Inspect and set up a project

Run from the source root. When a workspace contains a separate application repository, use `--project` before each command, for example `sidekick --project "./app" doctor`. Sidekick never switches roots automatically.

```sh
sidekick doctor
sidekick setup --dry-run
sidekick setup
sidekick doctor --scan --json
sidekick board workers
sidekick board resources
```

`setup` adds one marked collaboration section to the root `AGENTS.md`. It preserves the existing text and line endings, accepts an identical block and stops on edited or incomplete markers. To keep instructions untouched, use `init` below. Both commands use the same initialization checks and support the same flags. A fresh board has no active task or linked session.

On a fresh policy, setup selects presets from root entries. Python uses `pyproject.toml`, `requirements.txt`, `setup.py` or `Pipfile`. Node uses `package.json`, Rust uses `Cargo.toml` and Unity requires both `Assets/` and `ProjectSettings/`. Mixed roots combine matches. Other projects default to `generic`. Explicit presets override detection. Review the preview for subprojects, untracked files and generated assets. A saved policy is preserved on later runs.

### Understand diagnostics

`doctor` inspects the runtime, board, lock, pending saves, file policy, Git privacy rules, instructions and link presence without writing to the workspace. Add `--scan` to hash the selected files and check active assignments. Only the designated Director should run `--director`, which validates private links and the current session. Use `--json` for structured diagnostics.

| Status | Next action |
| --- | --- |
| `needs-setup` | Preview setup and review what is missing. |
| `needs-connect` | Local setup is complete. Link sessions when collaboration is needed. |
| `linked` | A links file exists. The Director can check its contents with `--director`. |
| `ready` | The current Director and at least one Worker are linked. Check actual availability before dispatch. |
| `blocked` | Resolve the failed checks and preserve existing work. |

A blocked diagnostic exits with 1. Other states exit with 0 unless `--strict` is set, in which case incomplete readiness exits with 2. Use `sidekick doctor --director --scan --strict` for a local readiness check. The CLI cannot verify a live application's project membership, message delivery or Worker availability.

A coverage warning means Git now tracks files that a saved policy excludes. The warning preserves the policy and reports the number of paths in `excludedTracked`. Review those paths before relying on the scan. Use `--director --scan` to check live bindings, Git checkpoints and stored originals together. Workers can inspect the shared local board without opening the private links. Keep both files out of Git.

### Initialize without changing instructions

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

All presets retain the [default scan rules](#configure-scan-scope). With no `--preset`, `init` uses `generic` and `setup` detects root markers. Combine presets by repeating the option. Names are explicit so a mixed project can choose its own scope.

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

1. Confirm the designated Director and the scope of authorization. Honor standing permission for session creation and delegation without requesting approval for each covered assignment or follow-up. Verify the actual project, working folder and sessions in the application. For small, well-defined work the Director can work directly.
2. From the designated Director, run `sidekick connect D1 --stdin --dry-run`, then `sidekick connect D1 --stdin` with the same verified input. Substitute the current board alias. The command binds that alias to the host-provided `CODEX_THREAD_ID`. Keep the host environment intact.
3. Run `sidekick doctor --director --scan`. Compare the verified Worker count with the app and inspect `sidekick board workers`. Only register Workers you intend to use.

Provide a private JSON stream with the following shape. Replace the placeholders in memory. In a terminal, wait for the hidden-input prompt and send the complete object on one line. Keep identifiers out of arguments, shell history, captured output and shared files.

```json
{"projectId":"<verified project>","workers":{"A":"<first worker>","B":"<second worker>"}}
```

On an idle, active board, the current Director can add aliases with the same project ID. Use unique aliases without whitespace or leading dashes. Avoid the reserved names `constructor`, `prototype` and `__proto__`. Existing aliases and previous Director links are preserved. Optionally include a `directors` map for a verified future successor. Adding a link never transfers a role. Use the [handoff procedure](#change-directors) for that. A repeat with the same values leaves the private file unchanged. Missing links on a board with previous work require reconciliation. Check the original project before restoring any missing identity.

The command serializes updates with the board lock, checks Git privacy and replaces only the local links file after validation. It prints change status and counts. If a save is interrupted, preserve both `.ai/local/sessions.json` and `.ai/local/sessions.json.tmp` if present, verify the original identities and resolve the interruption before continuing.

**Keep runtime data private.** Git ignores the live board, local links, recovery copies, locks, temporary saves and root handoff notes. The [empty board template](.ai/board.example.json) illustrates the starting state. Review the [file policy](.ai/file-policy.json) before sharing it with a team. Keep credentials, personal details and raw logs out of task descriptions, resource names and results. Anyone with local access to recovery copies may be able to read previous file contents.

These checks guard against mistakes in a shared workspace. Anyone who can edit the environment or local files can influence them. The Director still verifies authorization, identity in the host application and process completion.

## Run a task

### 1. Register the work

The Director uses `sidekick queue` for changes and `sidekick board` for inspection. Both commands accept `--help` outside a project. The following PowerShell 7.3+ example gives two Workers sequential tasks on the same file. Adapt the examples to your workspace. The queue accepts either one object or an array.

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
$requests | sidekick queue enqueue D1 --stdin
sidekick board workers
```

On an idle board with both Workers linked, T100 becomes `assigned` and T101 remains `queued`. The CLI manages states, proofs, results and reasons. Use only `id`, `version`, `worker`, `goal`, `acceptance`, `writes` and the optional `reads`, `dependsOn` and `resources`. Supply project-relative file paths. Empty `writes` means read-only. List every input that must remain stable in `reads`.

The CLI accepts a single JSON argument or a UTF-8 stream. Prefer the pipeline above on Windows, where command wrappers can alter quotes. Keep private identifiers out of all task fields. A file path cannot also be a directory for another unfinished task. For example, `reports` and `reports/log.txt` cannot both be file claims.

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
- **Confirmed failure.** Record the reason with `sidekick queue fail D1 T100 1 A 'One assertion failed, exit 1'`. Check whether the Worker has stopped. A failed command alone cannot establish that. A confirmed failure during review invalidates that review. Use `revise` to submit a new version.
- **Changed requirements.** For a queued, reviewed or blocked task, preserve work and confirm any previous execution has ended. Run `$newRequest | sidekick queue revise D1 T100 1 A --stdin 'Add boundary coverage'`. Pass the complete next request with the same ID, version incremented by one, owner, scope, dependencies, resources, goal and acceptance criteria. Queue position is preserved and proofs are renewed. Without a reason, the previous block reason or null is recorded.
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

At assignment, including promotion from the queue, Sidekick records a checkpoint with Git HEAD, branch, status counts, index state for outputs, file hashes and policy. At start confirmation, review and approval, Sidekick rechecks HEAD, branch, output index entries and stored originals. A changed checkpoint halts approval. Inspect the working files and staged changes, preserve them and revise the task if the baseline must change. Staging an unrelated file alone does not change the output checkpoint. Check access with `sidekick board git-status`. If Git refuses access, run in the verified repository owner's environment without bypassing ownership checks or changing session identity. A repository without a commit has a null HEAD. Outside Git the summary is null and local file recovery still works.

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
2. If D2 needs a link, the **outgoing D1** verifies the new session in the host. From D1, preview `sidekick connect D1 --stdin --dry-run` and then run `sidekick connect D1 --stdin` with the same private input. While paused, D1 can add only the nominated successor. Use the existing project ID and a single Director entry, with no Workers.

   ```json
   {"projectId":"<verified project>","directors":{"D2":"<verified successor>"}}
   ```

3. Confirm the pause, existing assignments, resource reservations and file baseline. Update and reread local `HANDOFF.md`. Record the request, decisions, open questions, task versions, evidence gaps, restrictions and first action. Keep transcripts and credentials out.
4. D2 verifies the user's choice, the outgoing Director's pause and actual session state. In D2, run `sidekick queue takeover D2 D1`. Confirm the new Director, unchanged tasks and paused board. Resume separately with `sidekick queue resume D2`. Before takeover, D1 can withdraw the nomination with `sidekick queue cancel D1 D2`.
5. A missing or inconsistent original connection needs manual reconciliation. Preserve local evidence, check actual sessions and avoid dispatch until the original links are verified.

### Recover an interrupted save

One writer holds `.ai/board.json.lock` through validation, scanning and replacement. It rereads the board, exclusively creates a temporary save and checks for intervening changes. Direct edits and cross-machine synchronization are outside this guarantee.

- Inspect `sidekick queue lock-info`. Confirm the owning process has exited. Time alone is insufficient. Check the latest reply, board and unfinished files.
- Only the current Director or the designated successor during a pause can run `sidekick queue recover D1 $owner` using the observed owner token. Recheck if it changes.
- The interrupted save is retained under `.ai/local/board-recovery-*.tmp`. Reconcile unapplied work manually and confirm message delivery separately.
- For a damaged owner token or a temporary file without a lock, suspend automatic recovery. Confirm all writers have stopped and preserve the board, temporary file and lock evidence.

## Project map

| Area | Files |
| --- | --- |
| Installation and setup | [CLI](tools/sidekick.mjs) · [Initializer](tools/init.mjs) · [Presets](tools/presets.mjs) · [Doctor](tools/doctor.mjs) · [Connection](tools/connect.mjs) · [Skill](skills/sidekick/SKILL.md) |
| Workflow and role selection | [Agent instructions](AGENTS.md) · [Director and Worker skill](skills/director-worker/SKILL.md) |
| Inspection and scheduling | [Board](tools/board.mjs) · [Queue](tools/queue.mjs) · [Workers](tools/workers.mjs) |
| Local coordination | [Sessions](tools/session.mjs) · [Board lock](tools/board-lock.mjs) · [History](tools/history.mjs) |
| Workspace checks | [Files](tools/files.mjs) · [Scan policy](tools/file-policy.mjs) · [Hash worker](tools/hash-worker.mjs) |
| File recovery | [Checkpoints](tools/checkpoint.mjs) · [Restore](tools/restore.mjs) |
| Verification | [Tests](test/) · [Workspace benchmark](bench/workspace.mjs) |

## License

Sidekick is available under the [MIT License](LICENSE). Copyright (c) 2026-2027 Sidekick Contributors.
