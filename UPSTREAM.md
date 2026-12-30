# Upstream source

This repository vendors Pi with a two-file OAuth adaptation. The reported Pi
revision identifies the official baseline, not a byte-identical checkout.

- Repository: https://github.com/earendil-works/pi
- Release: https://github.com/earendil-works/pi/releases/tag/v1.11.0
- Tag / version: `v1.11.0` / `1.11.0`
- Revision: `968e93846beaa5c881d32ed95dd8b7be072e323f`
- Path: `source/upstream/pi`
- Official tree: `2436071d2746f40b238fc5bf1f9e4294f05dfc92`
- Adapted tree: `af948589cfb6fe7a903bf48483636a209cd56c98`
- Under `packages/coding-agent/src/core/`, `client-identity.ts` omits Pi's application-specific Google AI Ultra client and `model-runtime.ts` omits its import and registration. Other applications require their own approval (upstream README). No other upstream files changed. Do not restore this client on upgrades.

RPC integration lives in `packages/pi-web-agent-server`, with the shared v1
contract in `packages/agent-contract`. See `packages/PROVENANCE.md`. Do not patch
the official snapshot to implement RPC features.

## Build

Project/server version: `0.7.0`. Contract version: `0.1.0` (wire protocol unchanged).
The Docker build compiles Pi from this snapshot and the backend from local
sources. It uses the immutable official model catalog pinned in
`source/upstream/pi/nix/model-catalog.json`, verifies its SHA-256, hydrates it only
inside the builder, then runs Pi's offline build. Network access remains necessary for image/package downloads and the
pinned catalog.

The CLI intentionally uses `dist/cli.js` rather than the default bundled entry,
so explicit preload guards and the CLI share the same SDK classes. Both paths
must be retested when upgrading Pi.

The old `vendor/` packages, `bridge-package.lock.json`, and their verification
scripts describe the historical 0.1.0 release only; they are not current build
inputs. Run `sh tests/verify-upstream.sh [OFFICIAL_PI_1_11_0_DIR]` in Docker with
Git and Node before installing dependencies. It checks the adapted Git tree and
reconstructs the official tree ID by replacing only two index entries with
known official blob IDs. The optional argument also checks a clean official export.

## Frontend coordination

Pi Agent Web must accept this backend's reported `1.11.0` and complete joint acceptance before deploying
the upgraded pair. This repository does not alter Web code or claim frontend
acceptance.
