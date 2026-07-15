# Contributing to daybook

Thanks for helping. daybook stays small on purpose: a local-first activity journal plus a receipt ledger — not an orchestration framework.

## Quick loop

```bash
npm run check
npm run check:jsonl
npm run check:security
npm run check:receipts
npm run build:standalone   # if you changed src/
```

Open synthetic-only `standalone.html`, or run `npm run dev` and use the URL printed by the server.

## Rules that keep the project star-worthy

1. **Keep sources separate.** Activity JSONL and receipt ledger have independent schemas and projections.
2. **No secrets in git.** Never commit `data/*.local.*`, real session text, `.env`, tokens, or cookies.
3. **Public build = demo data only.** Local ingest may read your machine; it must write only to git-ignored files.
4. **No relationship inference from activity.** Same-project activity stays `relationship unknown`.
5. **Keep `src/projection.js` pure** — no network, no disk, no hidden clocks that change output.

## Pull requests

- Prefer one focused change per PR.
- Include the check commands you ran and their results.
- If UI changed, attach a desktop screenshot (and mobile if layout is affected).
- Do not expand scope into multi-agent orchestration, cloud sync, or paid services unless an issue already asks for it.

## Handoff format

Read [docs/evidence-model-v2.md](docs/evidence-model-v2.md), [docs/handoff-format.md](docs/handoff-format.md), and [docs/receipt-ledger.md](docs/receipt-ledger.md).
