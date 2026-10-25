# SSE backpressure investigation — 2026-10-25

## Status and evidence boundaries

- Code mechanism: confirmed in the fixed release image, and reproduced at unit and real HTTP layers.
- Production image identity: awaiting the user's actual online imageID. The image below must not yet be described as the production image.
- Production causation: not established. Matching socket error text is not sufficient to attribute the incident.
- No production deployment, product-code patch, Web modification, external provider, host port, or production data was used.

## Incident information supplied by the user

- Incident: `2026-10-25T08:19:36Z` (Beijing `16:19:36`), failed SSE cursor `8877`.
- Additional failed cursors: `12801`, `13913`; timestamps pending.
- Web reports `failed to pipe response → terminated → UND_ERR_SOCKET: other side closed`. Original logs lack timestamps, so precise correlation is not currently possible.

## Fixed release image and installed implementation

Image: `registry.aoliyougei.com/aoliyougei/pi-agent-rpc@sha256:0ed063fe13b229c9b1234caa1208adf71b0187107ed3edec49c96d4f99e753b2`

Platform: linux/amd64. Runtime: node user, Node 22.23.2. Isolated container: `rpc-sse-diagnostic-20261025`, network mode `none`; HTTP uses container loopback only.

Installed module: `/usr/local/lib/node_modules/@aoliyougei/pi-web-agent-server/dist/routes/events.js`

Module SHA-256: `3ac5cd023030e8d4863a17aac2904af91123db4207d6940ca163ed1d6a69d02b`

The installed writer contains:

```js
if (!response.write(text)) {
    closed = true;
    response.destroy();
}
```

This writer handles heartbeat, initial data, buffered replay, and live events. `write(false)` signals backpressure, not a failed write. Destroying immediately can discard queued headers/events. After setting `closed`, later replay writes are skipped, and no drain retry occurs. This is an observed mechanism, not a production root-cause conclusion.

## Reproduction method

Script: `tests/sse-backpressure-diagnostic.mjs`. Run with `node` inside the fixed release container after uploading it to `/tmp/`. It imports the installed route and buffer without modifying installed files. Instrumentation wraps response `write` and `destroy`, logging UTC timestamps, monotonic milliseconds, frame bytes, event ID, return value, queued bytes, and high-water mark. Payload contents are not logged.

Synthetic buffer setup appends 8877 seed events, then test events. `Last-Event-ID: 8877` replays synthetic IDs starting at 8878. This deliberately exercises the same numeric cursor as the incident, but does not recreate the incident's actual session, buffer, event sizes, or data. Replay data is seeded directly into the installed EventBuffer; the live case uses the installed event projection and broadcast path. The harness invokes the actual route through a real Node HTTP server, not the full authenticated application or Web proxy.

### Unit layer

Controlled response, installed route/private writer:

- `write(true)`: heartbeat, connected frame and replay event are written; no automatic destroy.
- Forced `write(false)` on replay ID 8878: 1072-byte frame, immediate destroy; subsequent channel cleanup does not recover it.
- Unit queue values are simulated (1148 bytes, configured HWM 65536); they establish branch behavior, not actual Node backpressure. Actual threshold behavior is tested below.

Both assertions passed.

### Real HTTP results

Run: `2026-10-25T08:38:10.772Z` through `08:38:11.461Z`. Native response HWM: **65536 bytes**. No artificially slow reader or reduced HWM was needed.

| Case | Event/frame size | Cursor | Write and queue | Client result |
| --- | --- | --- | --- | --- |
| Small replay control | 176-byte event frame (128-byte text) | request 8877; event 8878 | write succeeds | HTTP 200; ID 8878 received; intentionally aborted after 500 ms, not a server failure |
| Large replay | 131120-byte event frame (128 KiB text) | request 8877; event 8878 | false; queue 305 → 131434 | fetch failed; `UND_ERR_SOCKET: other side closed`; zero body bytes |
| Burst replay | 100 planned frames, 1072 bytes each | request 8877; first false at 8938 (61st replay frame) | false; queue 65045 → 66124 | fetch failed; `UND_ERR_SOCKET: other side closed`; zero body bytes |
| Large live event after headers | 131117-byte frame (128 KiB text) | no request cursor; live ID 1 | false; queue 0 → 131126 | HTTP 200 and 76 initial bytes received, then `terminated`, cause `UND_ERR_SOCKET: other side closed` |
| Expired cursor control | normal JSON error | request 1 | no backpressure destroy | HTTP 409, 109-byte body, normal completion |

Queue sizes include Node HTTP framing/headers, unlike SSE frame byte sizes. In the burst case the installed replay loop continues iterating, but the writer suppresses all writes after destroy. Even a client actively reading cannot drain between synchronous replay writes before the event loop yields.

### Destroy/client timing alignment (same process clock)

| Case | First false write UTC / monotonic ms | Destroy UTC / monotonic ms | Client error UTC / monotonic ms | Destroy → client error |
| --- | --- | --- | --- | --- |
| Large replay | 08:38:11.326 / 555.196 | 08:38:11.326 / 555.233 | 08:38:11.329 / 558.328 | 3.095 ms |
| Burst replay | 08:38:11.338 / 566.758 | 08:38:11.338 / 566.781 | 08:38:11.340 / 569.231 | 2.450 ms |
| Large live | 08:38:11.449 / 678.311 | 08:38:11.449 / 678.377 | 08:38:11.450 / 679.340 | 0.963 ms |

All diagnostic assertions passed (exit 0). These assertions confirm existing failure behavior, not correct backpressure handling. Full JSONL includes every write and client/server lifecycle event, retained inside the task container at `/tmp/sse-backpressure-evidence.jsonl`.

## Interpretation and next evidence

The release image demonstrably turns ordinary backpressure into an abrupt socket close. One large event and a synchronous burst of smaller replay events independently reproduce `UND_ERR_SOCKET`. If headers have already reached the client, the same mechanism also reproduces `terminated`.

This is consistent with part of the reported Web error chain, but `failed to pipe response` itself has not been reproduced through Web. No Web/browser/proxy experiment was performed. There is no timestamp-aligned production RPC write/destroy record yet, and the online imageID remains unconfirmed. Thus the incident remains **unattributed**.

To connect this mechanism to the incident, obtain: actual production imageID; timestamped Web errors and request/session correlation; how the Web query cursor maps to RPC Last-Event-ID; RPC connection close/destroy evidence; available replay count and encoded byte sizes immediately after the failed cursor. A large cursor number alone says nothing about frame sizes, backlog, or cursor expiry. Do not collect production message contents or credentials for this purpose.
