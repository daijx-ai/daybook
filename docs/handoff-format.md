# Daybook data formats

Daybook has two independent local formats. They are intentionally not merged into one object full of optional fields.

## v1 Activity Event

`data/events.sample.jsonl` and gitignored `data/events.local.jsonl` contain daily activity entries used by the journal UI.

- The public sample is synthetic.
- `npm run activity:import` creates passive local activity.
- Legacy `npm run ingest:local` remains as a compatibility alias.
- Activity import records `relationshipEvidence: "none"`, `state: "observed"`, and `payload.status: "unknown"`.
- `parentEventId` or `payload.stance` in a legacy activity object never upgrades it to a relationship.

Multiple Agent identities on one project can project only as `shared activity · relationship unknown`.

Validate an activity file with:

```bash
npm run check:jsonl
node scripts/validate-jsonl.mjs data/events.local.jsonl
```

## v2.1 Receipt Event

Receipt JSONL is written only through the Receipt CLI and lives in a separate ignored ledger. It includes operation identity, parent lineage, hash-chain evidence, artifact identity and SHA-256, evidence levels, and privacy assertions.

```bash
npm run receipt -- help
npm run receipt -- version
```

See [evidence-model-v2.md](evidence-model-v2.md), [receipt-ledger.md](receipt-ledger.md), and the machine-readable schemas:

- [`schema/daybook-receipt.schema.json`](../schema/daybook-receipt.schema.json)
- [`schema/daybook-report.schema.json`](../schema/daybook-report.schema.json)

Activity import cannot create receipt relations. Receipt projection never requires a passive session log.
