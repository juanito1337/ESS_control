# Reviewable passive Shadow release

The user wants to judge Node-RED's proposed EV charging against published Tibber
prices. The HA comparison shows both on the same Berlin timeline, with exact
planned overlaps, the current tariff when applicable, a concise explanation of
plan status, and recognizable marks for selected windows. No speculative plan
or claimed execution. Retain the current overview, diagnostics and history.
Native HA cards, existing entities, stable view paths.

A trustworthy comparison requires the same semantic plan ID on status and
plan, fresh sources, and guarded plan validity. Preserve the original
independent price display during missing or invalid planning. Continue reporting
read-only status after completed boot even with an invalid ledger, while keeping
the plan and all write gates fail closed. The existing broker-connect replay
remains separate from ordinary BOOT and EVENT gates. Diagnose a
recognized Tibber auth failure inside HTTP 200 using a fixed code. Fix the
reproduced replug defect where JavaScript treated null meter as reset evidence.
The observed restart without confirmed history remains a recovery case.

Deliver one local archive with the passive Node-RED flow, native HA files,
supervised upgrade instructions, and checksums. Reuse configured node
identities when supported. All development and tests use local synthetic
data. Installed acceptance and any hardware or deployment remain supervised.
