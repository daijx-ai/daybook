<div align="center">

# daybook

### A local receipt ledger where coding agents leave verifiable handoffs across sessions and Worktrees.

**让 Codex、Claude Code 等 Agent 在会话和 Worktree 之间留下可验证的本地交接凭证。**

![DEMO · SYNTHETIC — daybook evidence view](docs/screenshots/threads.png)

<sub>Screenshot data is synthetic. Agent identities are declared, not authenticated.</sub>

**[▶ Synthetic demo](https://daijx66-crypto.github.io/daybook/)** · [Evidence model](docs/evidence-model-v2.md) · [Receipt ledger](docs/receipt-ledger.md)

</div>

---

Daybook is a local-first activity journal plus a receipt ledger. It is not an Agent orchestrator, chat system, or semantic inference engine.

The product keeps three modes visibly separate:

1. **Try the synthetic demo.** Public fixtures show the complete interface and are permanently labeled `DEMO · SYNTHETIC`.
2. **Import local activity.** Passive Codex, Claude Code, and experimental Hermes adapters show what was observed. Same-project activity remains `relationship unknown`.
3. **Record a receipt-verified handoff.** Agents explicitly write offer/response receipts with parent lineage and artifact hashes. The report revalidates current bytes.

## Receipt-first quick start

No account, API key, cloud service, handwritten JSON, or runtime dependency is required.

```bash
npm run receipt -- init
npm run receipt -- handoff --from codex --to claude_code --project daybook --artifact HANDOFF.md --summary "Parser handoff"
npm run receipt -- respond --agent claude_code --parent last --artifact HANDOFF.md --stance accept --summary "Artifact bytes verified" --report
```

The result may be `receipt-verified handoff`, `explicit declared disagreement`, `shared activity`, or `unknown / unverified`. Agent identity always remains `declared`; `authenticated` is always `no`.

Use an explicit shared ledger across sessions or Worktrees:

```bash
npm run receipt -- handoff --ledger-root /safe/shared/ledger --artifact-root . --artifact-root-id worktree-codex ...
npm run receipt -- respond --ledger-root /safe/shared/ledger --artifact-root . --artifact-root-id worktree-claude ...
npm run today -- --ledger-root /safe/shared/ledger
```

See [docs/receipt-ledger.md](docs/receipt-ledger.md) for operation IDs, Git common-directory mode, audit, recovery, and privacy limits.

## Activity import

```bash
npm run activity:import
```

`npm run ingest:local` remains a compatibility alias. It is an **activity import**, not a handoff detector. Its output explicitly carries `relationship evidence: none`.

- Codex and Claude Code local session adapters are best-effort passive activity importers.
- The Hermes Markdown adapter is **experimental** and is not a stable Hermes runtime export.
- Passive activity never creates handoff, collaboration, `co_worked`, agreement, disagreement, acceptance, response, or Agent conversation claims.
- Multiple Agent identities on one project display as `Shared project activity · relationship unknown`.

Local output is written only to gitignored files. The public build contains synthetic fixtures only.

## Today

```bash
npm run today
```

Today imports passive activity, prepares a private human-readable activity report, reads an explicitly configured receipt ledger when supplied, and starts a local server. It reports activity count, receipt count, verified relationships, unknown relationships, and whether the view is synthetic.

```bash
npm run today -- --ledger-root /safe/shared/ledger --port 5177
```

Port `5177` is only preferred. If occupied, Daybook safely selects a nearby free port, prints the actual URL, and does not access or stop the existing service.

With no receipts, activity still works and no relationship is invented. With no data, the setup screen explains both paths.

## Evidence boundary

- `DEMO · SYNTHETIC` proves nothing about local ingest.
- Activity import proves only passive activity facts.
- `receipt-verified handoff` proves a valid local receipt chain plus matching current artifact bytes.
- `explicit declared disagreement` proves an explicit declared stance on a valid chain, not which side is correct.
- Receipt files can be edited or deleted by someone with filesystem access; hash-chain and audit checks detect many mutations but the ledger is not immutable or tamper-proof.

Read [docs/evidence-model-v2.md](docs/evidence-model-v2.md) before making product claims.

## Architecture

```text
data/events.local.jsonl ──► activity projection ─┐
                                                 ├─► local Daybook UI
receipt ledger/events.jsonl ─► receipt report ──┘
```

The schemas and storage remain separate:

- `src/projection.js` — pure v1 activity projection; passive data produces only neutral shared activity.
- `src/receipts/` — v2.1 contract, ledger, artifact verification, relation report, and CLI.
- `data/receipt-report.local.json` — safe gitignored browser projection; never the ledger itself.

## Verification

```bash
npm test
npm run check:receipt:first-value
npm run build:standalone
```

The Receipt Core retains concurrent append, operation ID idempotency, linked Worktree, stale lock, crash recovery, corruption, sensitive-path, binary, symlink, graph, deterministic report, zero-data, and small-data coverage.

## Privacy

Receipt mode does not read Agent conversations or private session logs. Artifact bodies are not recorded. Binary artifacts are stream-hashed. Sensitive names and symlink escapes are rejected before reading. There is no upload or telemetry.

Activity import has a separate privacy boundary: it may read configured local activity sources, redacts before writing, and writes only gitignored summaries. Do not confuse that adapter with Receipt Core.

## License

[MIT](LICENSE)
