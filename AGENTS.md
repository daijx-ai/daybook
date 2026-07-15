# AGENTS.md

Guidance for AI agents (and humans) working **on** this repo.

## What this is

daybook is a local-first activity journal plus a receipt ledger for coding Agent
handoffs. It is **not** an orchestration framework. Passive activity and verified
receipt relationships are separate evidence classes and must never be conflated.

## Architecture (don't break the data flow)

```
data/events*.jsonl ──► src/projection.js ─┐
                                          ├─► src/app.js
receipt ledger ──► src/receipts/report.mjs ┘
```

- Activity JSONL is the source for activity views. The separate receipt ledger is
  the source for receipt relationships. The browser consumes only their projections.
- `src/projection.js` must stay **pure**: no network, no disk, no `Date.now()` in
  ways that change output. Add a new view by adding a projection function.
- Passive activity never creates handoff, collaboration, agreement, disagreement,
  acceptance, response, or conversation claims. See [docs/evidence-model-v2.md](docs/evidence-model-v2.md).
- Only `src/receipts/` may project `receipt-verified handoff` or
  `explicit declared disagreement`.

## Hard boundaries (v2)

- Mock / JSONL / `localStorage` only. **No external API calls. No env/keychain/
  secret-store reads. No cron / background jobs. No real Feishu/Notion writes.**
- `npm run activity:import` (and compatibility alias `ingest:local`) may read
  local Claude Code / Codex activity plus experimental Hermes Markdown, but only
  writes redacted activity summaries with relationship evidence `none`.
- Never commit real agent journals — `data/events.local.jsonl` is git-ignored.
- Suspected secrets must be redacted *before* an event is written.

## Before you commit

```bash
npm run check          # projection contract
npm run check:today    # one-command date / empty / preserve contract
npm run check:jsonl    # passive activity JSONL format
npm run check:security # fake-token rejection guardrail
npm run check:receipts # receipt contract, ledger, privacy, graph, and replay
npm run check:receipt:first-value
npm run report:human   # refresh activity import + write private human-readable daily report
npm run build:standalone   # regenerate standalone.html if src changed
```

`standalone.html` is a generated synthetic-only single-file build — edit `src/`, then rebuild;
don't hand-edit the bundle.

Local human reports are private outputs: `data/daily-human-report.local.json` and
`reports/daily/*.md` are git-ignored and must not be committed.
