# Spec and contract gaps (backend)

Each item: where, what was unclear, and the safer default implemented.

1. Consent (spec consent section): a second active identical consent is rejected with 400. Safer than silently stacking proofs.
2. PUT family settings: merges. Omitted fields keep their value, instead of resetting to defaults (no silent loss of limits).
3. pairDevice: field validation other than the code runs only after a valid code, and an invalid body does not consume the code (an attacker cannot burn codes; a legitimate agent can retry).
4. Per-app consent requires an active base consent (400/403 otherwise).
5. Deletion and export "announced to all parents" (notifications): implemented as audit events only. Push covers only the five alert types of the notification settings.
6. Zero-minute auto requests: the ChildRequest schema has minutes >= 1, so withdrawn zero-minute auto requests are hidden from the child list. Mode-off withdrawals keep their minutes.
7. Time-zone switch copy does not bump config_version (also core-ref GAP-13); the lazy switch happens at the old zone's midnight.
8. Revoked device on confirm gives 404; confirm attempts count against the pairing limiter.
9. Wrong-kind but valid credential gives 403 (a device token on a parent route); an unknown or dead credential gives 401. A parent token on a device endpoint gives 401 (the device lookup finds nothing).
10. Methods not in the contract (405) are returned as bad_request in the error envelope.
11. Idempotency-Key must be a UUID, otherwise 400 bad_request. Adjustment idempotency hash includes the child id.
12. Cursors are the opaque insertion counter; a cursor that does not parse gives 400 "Bad cursor".
13. Export is built by the job (pending, then ready), not inline; the fixture shows the ready state only.
14. Audit date filters (`from`, `to`) use UTC dates, since the family has no zone of its own.
15. Pairing and invite codes are hashed with an HMAC using a server secret, with a kind prefix and a single indexed lookup (not stored in the clear, no scan).
16. No sqlite store; the production environment cannot start by design.
17. Child deletion keeps revoked session stubs so the child token receives `session_ended` rather than `unauthorized`; deleteFamily and the retention job remove them.
18. Revoking a device keeps `pending_token_hash` so a pending-rotation token returns `device_revoked`.
19. contract/never-upload.json is a placeholder with an empty list, so the default catalogs fail the production check; tests use a test catalog (`org.example.helpline`).
20. Fixture 07, step 6: audit page 2 of `action=usage.read` lists an `export.create` row, which the filter cannot return, and page 1 has a next_cursor with only two matches. The replay seeds three usage.read rows and compares status and next_cursor shape only on page 2; page 2 item bodies are not compared. The contract fixture should be corrected.
21. Fixture 07, step 4: the export download is compared except for `audit_events` and `exported_at`, which depend on the run.
22. Fixture 03, step 6 date oddities (also core-ref GAP-6) are replayed by setting the clock; no contract change needed beyond the note.
23. Fixture 10, step 4: the fixture's read shows no devices; the replay ignores `devices` there.
24. `bin/serve.js` runs jobs every 15 s (dev), not 15 min, so developers see results quickly.
