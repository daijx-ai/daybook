# Daybook evidence model v2

Daybook keeps three data modes separate. A richer story never upgrades weaker evidence.

## Synthetic Demo

- Public fixtures exist only to demonstrate the complete UI.
- Every demo surface is permanently labeled `DEMO · SYNTHETIC`.
- Demo handoffs and disagreements do not prove that passive local imports produced the same relationships.
- Screenshots and standalone builds must preserve the synthetic label.

## Activity Import

Activity import is a passive snapshot from a local adapter. It may record a declared Agent name, time, project, redacted summary, and explicitly observable command or file facts.

It can never, by itself, produce:

- handoff or response;
- collaboration or `co_worked`;
- agreement, disagreement, or acceptance;
- an Agent-to-Agent conversation.

Two declared Agent identities on the same project and calendar day project only as `shared activity` with `relationship: unknown`. Legacy v1 local events are treated by this same rule even if they contain older `accepted`, `done`, `parentEventId`, or `stance` fields.

The Codex and Claude Code adapters are best-effort activity importers over local session formats. The Hermes Markdown adapter is explicitly experimental and is not a stable Hermes runtime export contract.

## Receipt-verified relation

Receipt data is stored in a separate v2.1 ledger and projected independently from activity events. Only a valid parent/child receipt chain, revalidated at report time, can produce:

- `receipt-verified handoff`;
- `explicit declared disagreement`.

Every receipt relation displays:

- Agent identity: `declared`;
- authenticated: `no`;
- receipt chain: `verified` or `unverified`;
- artifact bytes: `verified`, `stale`, `missing`, or `unknown`;
- evidence level, parent receipt, timestamps, and failure reasons.

If any required evidence is missing, reversed, mismatched, stale, or cyclic, the relation is `unknown / unverified`.

`receipt-verified handoff` proves only that the local receipt chain satisfies the contract and the configured artifact bytes match at report time. It does not authenticate an Agent, prove that a summary is true, prove task quality, or prove that either participant understood the work.

`explicit declared disagreement` proves only that a valid child receipt explicitly declares `stance=disagree` with a reason. It does not prove which side is correct.

## Forbidden claims

Daybook v2 does not use these claims:

- proven Agent identity;
- authenticated Agent;
- immutable ledger;
- tamper-proof;
- agents genuinely talked;
- proven collaboration.

Any future evidence mechanism that would justify stronger language requires a separate contract and security review.
