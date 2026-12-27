# Pi 1.11.0 — RPC development candidate

Official `v1.11.0` commit `968e93846beaa5c881d32ed95dd8b7be072e323f`, nested checkout clean. Local tag `pi-agent-rpc:pi-1.11.0-candidate`; daemon-local manifest `pi-agent-rpc@sha256:ae7629bcf038ced2138a9d76dab152ff53f05a95439d885d159bcda39f338d04`, linux/amd64, node, Node 22.23.2. Server still reports 0.4.1, not the released 0.4.1 image. No push, release or deployment.

## RPC evidence

Docker dev container `rpc-pi111-dev`: official offline build and local tarball packaging (including pi-schema); npm 11.6.2 lock refresh, npm 10.9.8 ci and TypeScript build. Root `/tmp/t3` and node `/tmp/t4`: each contract 8/8, server 454 total, 453 passed, 0 failed, 1 complementary skip (inaccessible storage as root; root-only secret ownership as node). Upstream isolated `openrouter-cost.test.ts` 5/5 and `path-utils.test.ts` 34/34. The first complete image build request timed out; building the server stage separately and retrying the final build succeeded.

New `pi-1.11-compat.test.mjs` reproduced missing standalone usage/source, altered non-chat costs and a branch copied outside project storage before fixes. SDK fork now opens wx before descriptor writes: target lock is observed before creation. Other tests cover shared runtime credential settlement, stats command, CLI contention, rollback and project storage. Extension definitions use the SDK's TypeBox version for static typing; runtime validation belongs to the SDK. HTML export uses Pi's native iterative traversal instead of patching the old template.

Installed container `rpc-pi111-acceptance`, network none, loopback, temporary data, tests copied into `/app`. All six scripts passed twice. Logs `/tmp/<script-stem>.final` in the stopped container:

- `release-smoke.mjs`: installed CLI, authenticated versions, secret/health, bash persistence, restart and shutdown.
- `project-session-e2e.mjs`: storage, restart without LIST, cold detail/SSE/prompt, original JSONL, media, isolation and conflicts.
- `verify-session-lock.mjs`: CLI/RPC contention, independent sessions and signal release.
- `phase2-runtime-e2e.mjs`, `phase2-ui-e2e.mjs`: model/thinking, prompt, queue, abort, bash, compact, fork/clone, replay, extension/custom UI.
- `sse-backpressure-regression.mjs`: large replay, burst and large live writes drained to zero, ordered delivery, expired cursor 409.

## Joint test handoff — not yet executed

Keep v1 and existing capabilities. Both detail stats and get_session_stats use costSource provider/estimated/mixed, omitted with no valid totals. Zero counts. Preserve full PUT model config and mask credentials; do not infer intentional deletions from a partial editor. Test with Web's pinned build, disposable sessions and a local HTTP provider independent of extensions for Chat only. Include live and historical costs, config round-trip through Web, cwd, tools/errors, paths, compression and reconnect. Confirm environment and fixtures before joint testing.

Not verified: live credentials or paid providers, browser/Web, OS audit, multi-host locking, production workloads or large-session performance. Upstream whitespace warnings remain unmodified. No independent reviewer or full upstream suite.
