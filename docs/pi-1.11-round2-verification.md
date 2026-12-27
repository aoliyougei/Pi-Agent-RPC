# Pi 1.11.0 — second RPC candidate, 2026-12-26

Local image `pi-agent-rpc:pi-1.11.0-r2-candidate`, inspected manifest `pi-agent-rpc@sha256:7b7502392beb51247c35dfdf3312d4c03c37b161c1d20aaeee8cbca5335bac3b`. This is the exact tested probe image, not a rebuild. linux/amd64, Node 22.23.2, node (1000). Contract 0.1.0. No push or deployment. R1 retained at `pi-agent-rpc@sha256:ae7629bcf038ced2138a9d76dab152ff53f05a95439d885d159bcda39f338d04`. Do not substitute the released 0.4.1 image.

Authenticated installed `/internal/v1/version` before and after restart:

```json
{"protocolVersion":1,"serverVersion":"0.4.1","piVersion":"1.11.0","piRevision":"968e93846beaa5c881d32ed95dd8b7be072e323f","capabilities":["extension-ui","custom-ui","remote-files","subagents","session-locks","project-session-discovery"]}
```

## Changes and upgrade notice

- J06: `agents/settings.json` now controls registration and the start guard. Absent, unreadable, invalid or not literally true remains disabled. **Existing `builtInEnabled:true` settings take effect without migration. This can cause additional model calls and gives the integrated extension precedence over conflicting legacy pi-subagents tools.** Disable before upgrading if that is not wanted. No automatic rewrite of user selections. Chat only remains empty.
- J09: a manual SDK compaction that rejects after its manual aborted end event now returns HTTP 200 `{"success":true,"data":{"cancelled":true}}`. No error-string matching. Normal successes and true failures remain distinct. Abort still returns null data. No new event, required capability or protocol version. Only one manual compact command may be pending per wrapper.
- J12: a pending Promise does not keep Node running. With the HTTP listener closed R1 could exit while a real SDK credential modification was still pending. SIGINT/SIGTERM now hold the event loop until the registry snapshot's shutdown promises settle. The referenced interval is cleared on completion, not a 60-second deadline. A never-settling shutdown can still need external termination. SIGKILL, an OS failure, new work outside the snapshot and multi-host behavior are not covered.

## Reproduction and evidence

Docker dev `rpc-pi111-dev`, `/work`: two pre-fix failures (true read as disabled and provider exception instead of cancellation), then 26/26 targeted. `npm run build` succeeded. Root `/tmp/r2root` and node `/tmp/r2node` `npm test` each: contract 8/8, server 455 total, 454 passed, 0 failed, 1 complementary skip (inaccessible storage for root; root-owned Secret setup for node). Official checkout clean at the revision above.

Disposable containers `rpc-111-r2-red` (R1) and `rpc-111-r2-check` (R2), network none, installed packages, no host mounts, tests/ contents copied to /app including fixtures. Run `node credential-shutdown.mjs` and `node round2-runtime.mjs` separately, with a 90 s external limit. Random private test credentials only. R1 failed the enabled reload check and credential gate. On R2 both passed. `/tmp/<stem>.final` in the R2 container also records passes for release-smoke, project-session-e2e, verify-session-lock, phase2-runtime-e2e, phase2-ui-e2e, sse-backpressure-regression. No Web or Chromium in this run.

`round2-runtime.mjs` uses a loopback openai-completions model and real pi-agent-rpc processes. Verified disabled → enabled reload, explicit empty selection, new session, SIGTERM/restart using same storage, Agent call, child result and parent ID, disabling/reload. With a blocked model request and isCompacting=true, abort returned 200/null and compact returned 200/cancelled. No new compaction entry. An HTTP 400 model failure yielded RPC internal_error and no record. A successful retry wrote exactly one record and prompt continuation worked. An early fixture matched the delegation marker inside the summary prompt; restricted that response to the delegation phase. Not a product change.

### J12 sanitized timeline

`tests/fixtures/credential-gate.mjs` is a test-only `--import` probe using installed SDK internals. It starts a real `RuntimeCredentials.modify` on a temporary provider, holds its callback on a 1500 ms **unref** timer, and observes calls to the original settle/dispose methods. No IPC or keepalive in the probe. The driver sends actual SIGTERM after the pending marker. The shared case uses the real parent and completed child wrappers (same object by identity). No disposal observed. These are local generated API keys, not live OAuth. Times below are container epoch milliseconds; ordered within rows even where resolution is one millisecond.

| Event | R1 single | R2 single | R2 rejected | R2 shared (2) |
|---|---:|---:|---:|---:|
| Pending | 1798291323111 | 1798291200971 | 1798291205664 | 1798291215694 |
| SIGTERM | 1798291323137 | 1798291201000 | 1798291205692 | 1798291215726 |
| Settle start | 1798291323139 | 1798291201003 | 1798291205695 | 1798291215728 / 1798291215729 |
| Gate released | — | 1798291202473 | 1798291207165 | 1798291217197 |
| Modify resolved/rejected | — | 1798291202474 | 1798291207166 (failed) | 1798291217198 |
| Settle end | — | 1798291202474 | 1798291207166 | 1798291217198 twice |
| Process exit | 1798291323140 | 1798291202475 | 1798291207166 | 1798291217198 |

R2 exit codes 0. Fresh SDK AuthStorage read after exit confirmed the new key present on success, absent on rejection; shared case checked auth.json after exit. The probe observed one successful modification and both waiters resolving before exit. R1 exited before release. This demonstrates the controlled gap, not a production incident or proof of every provider's rotation behavior.

## Joint handoff

Web to coordinate J01–J12 with its new immutable candidate. For J10 see `tests/sse-backpressure-regression.mjs` response observation. Relay must propagate downstream false/drain upstream; avoid full-body accumulation. Record connection-local timestamps, IDs, byte counts, false writes, drain, destroy, close; no bodies or authorization. The accepted false-write frame is not part of the 8 MiB app queue. Distinguish the 30 s uninterrupted blocked episode from brief independent stalls. Real browser slow consumption, Web cancellation UI and full second-round joint acceptance remain outstanding.
