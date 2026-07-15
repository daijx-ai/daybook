# Receipt ledger

The Receipt CLI is local-only, zero-runtime-dependency JSONL tooling. It does not scan Agent sessions, read chat bodies, upload data, or authenticate Agent identities.

## First value

```bash
npm run receipt -- init
npm run receipt -- handoff --from codex --to claude_code --project daybook --artifact HANDOFF.md --summary "Parser handoff"
npm run receipt -- respond --agent claude_code --parent last --artifact HANDOFF.md --stance accept --summary "Artifact bytes verified" --report
```

The default single-directory ledger is `<artifact-root>/.daybook/`, which is gitignored.

## Explicit shared ledger

Use an explicit shared location when Agents run in separate directories:

```bash
npm run receipt -- init --ledger-root /safe/shared/daybook-ledger --artifact-root /safe/project-a --artifact-root-id worktree-a
```

Every writer must use the same `--ledger-root`. `--artifact-root` authorizes artifact paths for that one invocation; it is not the ledger. `--artifact-root-id` gives each authorized root a safe local identity.

Receipt and report output use `ledger://`, `receipt://`, and `artifact://` locators instead of absolute paths. The private artifact-root registry stays inside the ignored ledger.

## Git linked Worktrees

`--git-common-ledger` resolves the repository's explicit Git common directory and stores ignored receipt state at `daybook-receipts/` beneath it:

```bash
npm run receipt -- handoff --git-common-ledger --artifact-root . --artifact-root-id worktree-codex ...
npm run receipt -- respond --git-common-ledger --artifact-root . --artifact-root-id worktree-claude ...
```

Linked Worktrees share the ledger without copying `events.jsonl`. Artifact identity requires both the same explicit `artifactId` and matching SHA-256 bytes. A matching relative filename alone is insufficient.

## Operation ID and retry

- The CLI generates a safe `operationId` by default.
- A wrapper should provide `--operation-id` when it needs reliable retries.
- Same operation ID and same logical command returns `duplicate` without appending.
- Reusing an operation ID with different content fails with `OPERATION_CONFLICT`.
- Different operation IDs preserve legitimate repeated work, even when all other fields match.

`--parent last` is allowed only when exactly one pending offer targets the responding Agent. Multiple candidates fail with `AMBIGUOUS_PARENT`; use the exact event ID.

## Audit and recovery

```bash
npm run receipt -- audit --ledger-root /safe/shared/daybook-ledger
npm run receipt -- recover --ledger-root /safe/shared/daybook-ledger
```

Writers use an exclusive lock containing PID, creation time, operation ID, and a random token. Append uses a synced journal, locked append, fsync, and read-back verification.

Recovery may preserve and truncate an incomplete tail to the last complete receipt. It never repairs middle corruption, invents success, changes semantic fields, or silently deletes evidence. Middle corruption stops with preserved recovery evidence.

## Artifact and privacy policy

- Artifact paths must be relative to an explicitly authorized root.
- Symlinks and path escape are rejected before opening.
- Common credential names, hidden paths, private-key extensions, and cloud credential locations are rejected before hashing or appending.
- Files are stream-hashed with SHA-256 and limited to 64 MiB.
- Binary files are hashed as bytes and never inserted into report text.
- Artifact bodies and chat bodies are not recorded.
- There is no override that silently permits sensitive filenames.

## Local UI projection

`npm run today -- --ledger-root /safe/shared/daybook-ledger` revalidates the ledger and writes a safe, gitignored `data/receipt-report.local.json` projection for the browser. The public standalone build never embeds this file.

## Version and migration

The formal receipt contract is `2.1.0`; the report schema is `2.1.0-report`. Receipt and v1 activity JSONL remain separate. Importers route by schema and must not synthesize missing operation IDs, evidence levels, parent links, or relationship claims. Breaking contract or evidence changes require a new major version.

The stable CLI error codes and their recovery meaning are listed in [receipt-errors.md](./receipt-errors.md).
