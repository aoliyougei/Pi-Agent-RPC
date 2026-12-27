# RPC R4 — 2026-12-27, local candidate, not published

`pi-agent-rpc:pi-1.11.0-r4-candidate` = `pi-agent-rpc@sha256:b3bdcd6c3127e06fd9cd62e05fe13adb4ba36c703b334145d5f92fd60684362c`. Built once as `pi111-r4-probe` and tagged by ID after testing. linux/amd64, node 1000:1000, Node 22.23.2, Contract 0.1.0. Web R7 `pi-agent-web@sha256:fc026796f3f9c0f5da769bbb9320e2f28dd96ab5cabd0f13649c7581aa1e6e98` pairing pending. Web 0.2.9 needs separate verification. R7 + RPC R3 results are historical only.

## Source and change scope

Branch `feat/pi111-r4` based on `d548037f4b5cc466774440bf2ce97eff89162da3`, not the rejected local release. Server `packages/pi-web-agent-server/src` Git tree `3a7779ea61c6a313f82c822a444603359f6038c6`. Official Pi 1.11.0 baseline `968e93846beaa5c881d32ed95dd8b7be072e323f`, tree `2436071d2746f40b238fc5bf1f9e4294f05dfc92`, adapted tree `af948589cfb6fe7a903bf48483636a209cd56c98`. See [UPSTREAM](../UPSTREAM.md). Only `client-identity.ts` and `model-runtime.ts` under coding-agent core differ. The Pi-only Google AI Ultra desktop client and default registration are absent. Docker `sh tests/verify-upstream.sh` verified the 10,323-file adapted tree and reconstructed official tree; inserting an unrelated file in the disposable copy failed verification. Pattern search for the two Google client formats found no matches in installed `/usr/local/lib/node_modules`; not a general secret audit.

RPC `session-runtime.ts` resolves the saved selection on the current branch before SDK initialization. A registered virtual selection takes precedence over physical responses. A missing or unconfigured selection uses its original provider/id with no transport, not an SDK-chosen substitute. Prompt, steer, follow-up, compact and auto-name reject until a valid explicit selection or original model restoration. No fallback warning string parsing. This concerns RPC recovery, not standalone CLI history selection. An unavailable catalog entry may need refresh and explicit selection. The auth route and model panels are not hardcoded to exclude a provider name.

## Verification

Docker `rpc-r4-dev` based on adapted pi-builder with upstream dependencies retained: root `npm ci --ignore-scripts`, native fs-ext rebuild, `npm run build`, `npm test` as root and node. Each contract 8/8, server 460 total / 459 pass / 0 fail / 1 complementary skip (inaccessible storage as root; root-only Secret fixture as node). Initial compile using `findLast` exceeded the TS lib target; replaced by a reverse traversal. npm reported 1 moderate and 1 high finding in the builder; no scoped vulnerability assessment or unrelated updates.

`rpc-r4-check`, installed image, network none, no host mounts or ports. Copy `tests/` contents to `/app`. As node, all 11 scripts listed in [release notes](releases/0.5.0.md) passed, including real 30-second drain timeout, replacement/shutdown and SIGTERM credential settlement with shared runtime. No-token startup rejected. `node r4-runtime.mjs` uses temporary fixtures, random secrets, loopback provider and real RPC restarts. Authenticated `/internal/v1/version`:

```json
{"protocolVersion":1,"serverVersion":"0.5.0","piVersion":"1.11.0","piRevision":"968e93846beaa5c881d32ed95dd8b7be072e323f","capabilities":["extension-ui","custom-ui","remote-files","subagents","session-locks","project-session-discovery"]}
```

- O01/O04: absent in default HTTP OAuth list; direct login SSE returned unknown provider, no authorization URL.
- O02/O03: Web UI and stale browser selection pending, not RPC passes.
- O05/O06: Google API-key listing/auth and Vertex registration checked, not external inference.
- O07: nine other SDK OAuth registrations; HTTP list includes Codex; mocked auth flow and credential handling in server suite. No live external login/logout.
- O08/O09: synthetic historical OAuth file and session JSONL byte-identical across blocked operations; detail readable, original selection present in detail and runtime state.
- O10/O11/O12/O14: loopback positive control one call, counter reset before historical recovery. Previous unadapted image still listed Ultra; testing it with a synthetic Ultra grant timed out, not counted as a fallback reproduction. A separate missing-provider control on that image silently invoked the substitute once. On R4 with the actual Ultra identifier, saved model `google-ai-ultra/gemini-helium`, real cold starts, result excerpt below. Empty profile checked for zero available models. Every refusal checked `accepted:false` and the saved provider/model in the error. Explicit `set_model` persisted across restart.
- O13: same-name native registration accepted. A real local extension using the same ID with API-key auth and an incompatible synthetic OAuth grant failed closed without modifying credentials. With that test-only grant set aside by the harness, the extension answered the original selection after restart without another substitute request. Not a Google login or automatic credential conversion.

```text
fallback available: true rejected: prompt_rejected substitute calls: 0
fallback available: false rejected: prompt_rejected substitute calls: 0
fallback available: true rejected: prompt_rejected substitute calls: 0
PASS explicit switch, calls: 1 cold restart, historical credential unchanged
PASS extension re-supplied original model; no additional substitute requests
```

This is one-sided installed engineering evidence, not browser acceptance. No paid provider, real Google credentials, production workload or deployment.
