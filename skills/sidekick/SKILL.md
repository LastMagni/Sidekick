---
name: sidekick
description: Apply Sidekick to the current project, set up a shared Codex board, diagnose readiness, link Director and Worker sessions, or coordinate tasks through the Sidekick CLI. Use for natural-language requests to enable Sidekick in any language. Skip unrelated coding tasks.
---

# Apply Sidekick

## Find the target

- Honor the user's scope, language and current project instructions. For a request such as "Apply Sidekick here", handle inspection, preview, safe setup and verification in one turn. A request for advice or preview stops before any write.
- Check the app's current project, attached folders and working directory. Find the actual source root from the user's selection, existing board, manifests and Git metadata. If a workspace is a container with one clear application checkout, target that child. If several roots are plausible, ask which one. Never attach other folders or initialize the parent merely because a command started there.
- Use the installed `sidekick` executable (`sidekick.cmd` on Windows). Keep the same working directory or put `--project DIR` before every project command. Avoid executing a project-provided binary with the same name. If unavailable, use a known trusted checkout with `node /path/to/Sidekick/tools/sidekick.mjs`. Preserve Git ownership checks.

## Prepare once

1. Run `sidekick doctor --json`. Inspect failures, Git changes, existing instructions and policy. A paused board, lock, interrupted save, mismatched link or pending restore needs reconciliation. Preserve evidence and existing changes.
2. For `needs-setup`, run `sidekick setup --dry-run`. Check the selected root, proposed instructions and exclusions against tracked and untracked deliverables. Setup detects root-level Python, Node, Rust and Unity markers. For mixed or media projects use repeated `--preset`, `--exclude` and `--include` as needed. Keep a valid existing policy. Use `init` only when the user wants to keep instructions untouched.
3. Apply the reviewed command without `--dry-run`. Rerun the preview to verify no changes, then run `doctor --scan --json`, `board`, `board workers` and `board resources`. On an existing busy board, inspect current work and avoid reinitialization. Compare Git status with the original. Leave commits, pushes and application configuration outside a setup-only request.
4. Report the target, changes, verification and connection state. A configured board works without Workers. For setup alone, stop here unless the user designated this session as Director or requested live collaboration.

## Connect and operate

- Follow the user's standing grants for creation and delegation. Verify the designated Director, actual project, working directory, idle Worker sessions and their latest replies in the host app. Never assume a role from a board alias or a past conversation. Switching, closing or transferring roles requires appropriate authorization. Use only the Workers needed for the work.
- Only the current Director may connect. Read the Director alias from the board. Supply private JSON with `projectId` and optional `workers` and `directors` maps from alias to host session ID. The current Director ID comes from the host automatically. Use a private process input stream for `sidekick connect ALIAS --stdin --dry-run`, then `sidekick connect ALIAS --stdin`. A terminal-only host can start each command in a fresh interactive terminal, wait for the hidden-input prompt and write one JSON line through standard input. Keep the verified values in memory. Never put IDs in command arguments, tracked files, task descriptions or reports. If the host cannot securely provide verified identifiers, leave the board unlinked and explain the gap. Do not set identity variables or replace links.
- Run `sidekick doctor --director --scan --json`. Check the host again before dispatch. With no Worker, keep simple work local. For each assignment, use `queue enqueue`, check `board dispatch`, record `queue sent` and send once via the host. Follow the project instructions for acknowledgment, start, snapshot, tests, verify, review and completion. Compare actual commands, exit codes and diffs before approval. A board transition cannot send a message.
- Workers never inspect session links. Preserve existing work, hold ambiguous delivery and stop on mismatches. Never use setup to reset a board or take over another Director's role.
