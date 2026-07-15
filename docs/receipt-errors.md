# Receipt CLI error codes

Receipt CLI failures are machine-readable on stderr. A code describes the failed boundary; it never turns an incomplete operation into success.

| Code family | Meaning | Safe next action |
| --- | --- | --- |
| `CLI_*` | Missing, invalid, or unsupported command input | Correct the command and retry with the same explicit `operationId` |
| `SCHEMA_*`, `CONTRACT_*` | Receipt payload violates Contract `2.1.0` | Correct the payload; do not edit an appended receipt |
| `PRIVACY_REJECTED`, `PATH_ESCAPE`, `SYMLINK_REJECTED` | Artifact is outside the allowed privacy or path boundary | Choose a non-sensitive artifact inside the explicit root |
| `ARTIFACT_*` | Artifact is missing, changed while hashing, too large, or not a regular file | Restore or explicitly replace the artifact; report remains unverified |
| `PARENT_NOT_FOUND`, `PROJECT_MISMATCH`, `AMBIGUOUS_PARENT` | Parent selection cannot prove the requested chain | Use the exact valid parent event in the same project |
| `DUPLICATE_OPERATION` | The same logical operation already committed | Treat as an idempotent retry; no new receipt was appended |
| `OPERATION_CONFLICT` | An operation ID was reused with different content | Stop and investigate; use a new ID only for a genuinely new operation |
| `LEDGER_BUSY` | A live writer holds the lock | Wait for the writer; never delete a live lock |
| `RECOVERY_REQUIRED`, `LEDGER_TAIL_INCOMPLETE` | The ledger has an incomplete tail or recoverable journal | Run `daybook-receipt audit`, then `recover` |
| `RECOVERY_MIDDLE_CORRUPTION` | Corruption exists before the ledger tail | Stop; preserve evidence and restore from an audited source |
| `LEDGER_CHAIN_MISMATCH`, `RECEIPT_HASH_MISMATCH`, `EVENT_HASH_MISMATCH` | Receipt or hash-chain evidence no longer matches | Treat affected relations as unknown / unverified |
| `APPEND_VERIFY_FAILED`, `SIMULATED_CRASH` | Append did not complete its verified return path | Run audit/recover, then retry with the same operation ID |

Individual schema and artifact subcodes remain stable within Contract `2.1.x`. Adding a code is backward-compatible; changing its meaning requires a documented migration. The CLI must not expose absolute Home paths or artifact bodies in an error message.
