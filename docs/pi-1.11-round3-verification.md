# Pi 1.11.0 — RPC round three, 2026-12-26

Local only: `pi-agent-rpc:pi-1.11.0-r3-candidate`, manifest and tested image ID `pi-agent-rpc@sha256:ba46d040f69547e3b20a1402b1a0fe21872eecc0637ed951ae6baa28dba278f8`. Platform linux/amd64, node 1000:1000, Node 22.23.2. Contract 0.1.0. Source: `feat/pi-1.11-adaptation` at `d548037f4b5cc466774440bf2ce97eff89162da3` plus uncommitted Pi adaptation, R2 fixes and this change, not a release commit. Original upstream checkout clean at the revision below. R1 and R2 local candidates retained. No publication or deployment.

Authenticated response from installed server before and after process restart:

```json
{"protocolVersion":1,"serverVersion":"0.4.1","piVersion":"1.11.0","piRevision":"968e93846beaa5c881d32ed95dd8b7be072e323f","capabilities":["extension-ui","custom-ui","remote-files","subagents","session-locks","project-session-discovery"]}
```

## Scope

Only `packages/pi-web-agent-server/src/routes/events.ts` changed in product code since R2. A connection captures a fixed replay window of event references plus its initial control frames and mutable snapshots. Pop each frame once, encoding retained events on demand. A false write pauses this sequence until actual drain. Live events wait in the separate UTF-8 bounded FIFO and cannot overtake unsent history or custom UI. The fixed window survives buffer eviction; the writer releases references as it sends and drops the remainder on disposal. A client disconnected during asynchronous open no longer gets subscribed. No new 409 condition: valid retained requests are not refused on byte count.

8,388,608 bytes still limits queued **live** frames per connection. It is not a process memory limit. It excludes the Node-accepted frame, initial snapshots, retained history and serialization. An active replay can keep previously evicted events alive; the window is bounded by event count, not bytes. The deadline is 30,000 ms per blocked episode, not a lifetime deadline.

## Docker results

- `rpc-pi111-dev` `/work`: pre-fix failures for replay over the live limit, large snapshot, live queue accounting and disconnect during open. `npm run build` passed. `node --test test/events*.test.mjs test/event-buffer.test.mjs` from server workspace 24/24 (`/tmp/r3target`). Root `/tmp/r3root` and node `/tmp/r3node` `npm test` each contract 8/8; server 460 total, 459 pass, zero failures, one complementary skip (inaccessible directory as root; root-only secret fixture as node).
- `rpc-j10-replay-review` (R2, `7b750239…`) `/tmp/r3red`: cursor 31 succeeded, cursor 11 failed before headers with socket closed. R3 comparison below. No change to the R2 image.
- `rpc-111-r3-check` (R3, network none): tests directory contents copied to `/app`; run `node <stem>.mjs` as node. Logs `/tmp/<stem>.final`. All ten scripts passed: `release-smoke`, `project-session-e2e`, `verify-session-lock`, `phase2-runtime-e2e`, `phase2-ui-e2e`, `sse-backpressure-regression`, `credential-shutdown`, `round2-runtime`, `sse-replay-window`, `sse-replay-lifecycle`.

### Installed route + real HTTP, synthetic event source

`tests/sse-replay-window.mjs` checks status 200, exact ordered IDs and decoded data for 191 retained 48 KiB payloads. Bytes count only numbered SSE frames. Different payload metadata from Web's provider fixture.

| Cursor | IDs | Count | Bytes | false / drain |
|---|---|---:|---:|---:|
| 31 | 32–191 | 160 | 7,871,292 | 80 / 80 |
| 11 | 12–191 | 180 | 8,855,192 | 90 / 90 |
| 11 | 12–191 | 180 | 8,855,192 | 90 / 90 |
| 31 | 32–191 | 160 | 7,871,292 | 80 / 80 |
| 11 + 20 live at first drain before writer resumes | 12–211 | 200 | 9,839,112 | 100 / 100 |

Single retained frame 8,388,653 bytes and initial streaming snapshot 8,388,680 bytes each delivered intact with one false/drain. Unit tests also check custom UI ordering, mutable snapshot isolation, eviction, repeated deadlines and listener disposal.

`tests/sse-replay-lifecycle.mjs` holds a real non-reading TCP peer during replay of 256 × 64 KiB payloads. Last accepted ID 41 in all five runs. Verified sustained writableNeedDrain, removal of writer drain listener and zero late writes. A normal peer on the same session and one on another session both completed their requested replay during the stall.

| Cause | Blocked ms until close | Server destroys |
|---|---:|---:|
| Exactly 8 MiB live backlog allowed; next frame overflows | 353.92 | 1 |
| Client disconnect | 218.42 | 0 |
| Runtime replacement | 217.63 | 1 |
| Channel shutdown | 217.96 | 1 |
| Actual single uninterrupted drain timeout | 30000.97 | 1 |

These are transport and route tests, not a Chromium, production Web or provider-driven J10 pass. Direct installed process regressions additionally covered real Agent/child completion, empty tools, settings reload and restart, cancel/null and manual compact cancellation, provider failure, retry, credential modification success/failure and parent/child SIGTERM settlement. Shared case observed one write before both settlements and exit. No real OAuth, external model or production workload.

## Handoff

Freeze the new Web digest separately and verify live identities, then retest J01–J12, particularly J06 settings clicks and J10-A–J including the original provider-driven cursor sequence and actual overload reconnect. Use the R3 observations rather than R2 line numbers. Not a release approval.
