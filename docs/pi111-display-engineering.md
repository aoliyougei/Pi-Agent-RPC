# RPC-WEB-PI111-PHASE2-DEV-01 — engineering readiness, 2026-12-28 UTC

Base fda017dc7f74dc3123f373df0d9f68f97eed31d1, feat/pi111-display (uncommitted). Frozen -03 interfaces implemented in RPC only. No release metadata change. No candidate or Web run. Native self-review only.

Docker rpc-display-dev (4c581915b6a3), pi-agent-rpc:pi111-r4-upstream @ sha256:8212e2f7015a7f1bfa8473af7ed482dc442e64debf6145c074dba88dac6740df, Node 22.23.2. /work/source/upstream/pi points to /build/pi; npm ci --ignore-scripts, native fs-ext rebuild, npm run build, npm test. SDK and built server linked to global module paths; pi-agent-rpc invokes compiled dist/main.js. This is a development setup, not an installed image. Loopback providers and temporary sessions, no published ports.

## Evidence ledger

Retain container /e and /tmp/display-checksums. Directory upload initially flattened packages/tests. Two setup jobs overlapped (base passed, base2 failed slow-client timeout); subsequent offline serial install succeeded but serial suite saw new test files in progress, not a pristine control. No standalone uncontended clean baseline claim.

- red: 5 expected failures / 30 (metadata projection and route, selection, summaries, grouping). red-r4-runtime: missing cold availability. red-phase2-ui-e2e and red-ui2 stalled in teardown with pending dialog, terminated; red-ui3 diagnostic confirms undefined summary. green: 30/30. green-phase2-ui-e2e and green-r4-runtime passed.
- root: old pagination fixture deep-compared entire stats; kept old scalar assertions and added exact conversation/compaction totals. node: slow-client timeout also seen on baseline; 10 ms fixture wait before burst, no proven cause. No changes to backpressure or timing expectations. root2 and node2 passed. ui-final confirms SDK appendUsage -> SSE entry_appended -> one cache_warm snapshot, not a real warming call.
- perf-before/after: initial serialized model keys expensive; switched to nested maps and direct token accumulation. ref/opt: separate Node processes running tests/display-perf.mjs with /tmp/base.mjs or default. 100k synthetic independent usages, 64 models, 4 passes each. Warm median elapsed 7.89 vs 51.58 ms; peak process RSS 101712 vs 114820 KiB. No additional SessionEntry pass or file read in grouping. This does not measure cold JSONL parsing, full-route RSS or production latency.
- final-build succeeded; final-root and final-node each Contract 8/8 and Server 463/464, zero failures. Root skips inaccessible storage; node skips root ownership. end-phase2-ui-e2e and end-r4-runtime exit 0 as node. Real HTTP/SSE: summary vs full, duplicate parameter downgrade, unauthenticated rejection, classification, no-store, completed removal, custom control. O10 cold state, placeholder, substitute calls 0/0/0, explicit switch/send 1, same-name extension and credentials preserved. Stats agree across detail and command.

Final SHA-256:

```
777a651fd3c7eda0ed5781b6cc0e1567b86db98e824ebda4bca77814a049fbb0  final-root
f6a26cf76f006b0b28cffd1e72a2cc5e795aa4e874f12270858d9338fce8f0f9  final-node
32c0ed58ee83602e39763a1c4fdf11d685b69a8c872268b6124b76ac249892a7  end-phase2-ui-e2e
0f95fc419a1f1eb0b9a7bb55bc947e258c7cf7ccfcd1b8c58fa565f700857881  end-r4-runtime
```

## Handoff

Eligible for candidate preparation review only. Agree versions and candidate authorization separately. Verify installed artifacts, Web Contract parity, UI downgrade, tier boundaries, virtual selection, replay/admission races, multi-client state and cold detail costs in the agreed V01–V15 matrix. No joint PASS claimed. No billing, paid provider or external auth tests. Keep the worktree and evidence until separately authorized.
