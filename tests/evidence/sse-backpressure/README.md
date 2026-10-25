# Bounded SSE backpressure candidate evidence

## Candidate identity

- Daemon-local tag: `pi-agent-rpc:sse-backpressure-candidate`
- Immutable local manifest reference: `pi-agent-rpc@sha256:e4392c772f7a3b10112ca90acebf34893b0cc68c98580a7dbad5026724bfb289`
- Platform/user: linux/amd64, node; Server 0.4.0, Pi 1.4.0. Version metadata was intentionally not changed for this unreleased candidate.
- Not pushed. Registry `test` and `latest` were not modified. No deployment or Git commit.

## Change

Only production change: the private writer in `packages/pi-web-agent-server/src/routes/events.ts`.

A false write accepts the current frame and starts a single drain listener plus a 30-second deadline. Later frames wait in FIFO order, with an 8 MiB UTF-8 byte limit. Drain resumes without duplicating the accepted frame and clears the old deadline; another false write starts a fresh deadline. Heartbeats are skipped while blocked. Queue overflow, drain timeout, or write error destroys the response. Client close releases queued strings, drain/error/close listeners and the deadline. Channel shutdown destroys blocked responses rather than leaving queued writes alive; normal shutdown ends writable responses. Existing route close cleanup removes the heartbeat interval and channel writer membership.

The 8 MiB limit covers application pending frames, not the frame already accepted by Node, the event replay buffer, serialization temporaries, or total process memory. A single large accepted frame may exceed Node's high-water mark; it is not retransmitted or split into different protocol messages.

No event format, IDs, cursor handling, buffer retention, routes, Web, SDK, or storage behavior was changed.

## Verification

All execution was inside task containers; installed-image tests used no external network, published ports, production data, or paid providers.

- `sse-red.log`: before production changes, new unit regressions yielded 7 failures / 2 passes. Failures include premature destroy, missing deadline semantics, and uncaught synchronous write failure. Later an exact 8 MiB boundary case was added.
- Docker TypeScript build passed.
- `sse-full-root.log`: contract 8/8; server 449 tests, 448 passed, 0 failed, 1 skipped (root cannot exercise inaccessible directory permissions).
- `sse-full-node.log`: contract 8/8; server 449 tests, 448 passed, 0 failed, 1 skipped (root-owned secret fixture setup requires root). Complementary root run covers this fixture.
- Unit tests in `events-backpressure.test.mjs`: order across replay/live events; no duplicate accepted frames; repeated backpressure; UTF-8 queue accounting; exact 8 MiB boundary and overflow; 30-second timeout; deadline cancellation/reset; close/error/shutdown cleanup; synchronous write throw. Deadline tests use Node mock timers, not a real 30-second HTTP wait.
- `events-route.test.mjs`: existing small-event snapshot, reconnect replay, expired/unknown cursor, shutdown cleanup; real slow TCP client is disconnected after exceeding bounded pending capacity.
- `sse-fixed-http.jsonl`: installed route plus real HTTP loopback regression. Every write logs timestamp, frame bytes, cursor, result, queued bytes and high-water mark; drain/client/server lifecycle events included.
- `sse-smoke.log`: installed CLI/server versions, secret enforcement, unauthorized/ready/live, healthcheck port, bash persistence, restart, graceful shutdown all passed.

### Installed HTTP comparison

Native response HWM is 65536 bytes. Synthetic request cursor 8877 is not production data.

| Case | Observed false write | Result after drain |
| --- | --- | --- |
| Small replay | none | 200; event 8878 received |
| Large replay | 131120-byte event, ID 8878, writableLength 131434 | 200; 131196 total SSE body bytes; event 8878 exactly once |
| Burst replay | ID 8938, 1072-byte frame, writableLength 66124 | 200; IDs 8878–8977, all 100 in order exactly once; 107276 bytes |
| Large live event | 131117-byte event, ID 1, writableLength 131126 | 200; 131193 total SSE body bytes; event 1 exactly once |
| Expired cursor | none | normal 409 response, 109 bytes |

Successful streams remain open until the harness intentionally aborts at 500 ms. Logged AbortError is that explicit test cleanup, not a server disconnect. Unlike the old release, large/burst cases produce drain events and no UND_ERR_SOCKET. Tests assert success and full receipt, rather than merely accepting the absence of an error.

Reproduce installed HTTP checks by uploading `tests/sse-backpressure-regression.mjs` to the candidate container and running `node /tmp/sse-backpressure-regression.mjs`. It imports installed modules without modifying them; uses a synthetic runtime, not the full authenticated server. The release smoke separately exercises the actual application.

## Boundaries

No Web/browser/proxy joint test or production incident attribution. Production imageID and timestamp-correlated RPC/Web incident evidence are still pending. The original `2026-10-25T08:19:36Z` / cursor 8877 report remains separate from synthetic reproduction. Build npm output reported 8 findings (5 moderate, 3 high) in its combined dependency graph; no fresh scoped audit or dependency remediation was performed. No dependency files changed.
