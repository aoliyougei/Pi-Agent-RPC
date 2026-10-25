# Pi Agent RPC Development Guidelines

## 1. Project Scope and Reference Documents

This project is a standalone authenticated HTTP/SSE backend built on the official Pi SDK. It is neither the Web frontend repository nor a fork of upstream Pi.

- `README.md`: build, runtime, and acceptance entry points.
- `UPSTREAM.md`, `SOURCE_MANIFEST.json`: the current official source version, exact revision, and build provenance.
- `packages/agent-contract/`: shared protocol, commands, events, capabilities, and error types.
- `packages/pi-web-agent-server/`: RPC routes, SDK adapters, session runtime, and locks.
- `source/upstream/pi/`: the official source snapshot without project-specific patches.
- `Dockerfile`, `scripts/pack-pi-packages.mjs`: multi-stage builds and local tarball packaging.
- `packages/*/test/`: package-level unit and integration tests. Root `tests/` contains cross-package tests, post-installation acceptance checks, and fixtures. Follow the owning module's existing organization when adding tests.
- `docs/project-session-discovery.md`: cwd, session discovery, and cold-recovery interfaces.
- `docs/releases/`: actual verification results and known limitations for each release. Do not rewrite historical records.
- `deploy/kubernetes/base/`: deployment templates. Editing a template does not constitute deploying it.

Versions are defined by the current source and manifest; this file does not duplicate fixed version numbers. `vendor/`, `bridge-package.lock.json`, and `tests/verify-artifacts.sh` are historical artifacts, not inputs to the current build.

## 2. Acceptance Environment

Use task-owned containers, temporary agent/project data, and random test tokens for acceptance testing. Do not use production data or replace live services. Do not publish host ports by default.

## 3. Implementation and Git Workflow

1. Inspect the workspace and task-related code, tests, and configuration before making changes. Preserve existing user changes.
2. Establish the task scope. Confirm the approach for complex or high-risk changes; implement simple changes directly.
3. Follow the branch specified for the task. Use a feature branch or worktree when isolation is needed; do not switch or clean the user's workspace without authorization.
4. Keep changes focused and follow project conventions. Add necessary regression tests for behavioral changes and verify according to the impact.
5. Review the intended commit contents before committing. Exclude credentials, local `.pi/` data, and unrelated artifacts.

Git commits, merges, pushes, tags, image publication, and deployment must stay within the user's authorization. An explicitly authorized sequence does not require repeated confirmation at every step. Ask when the target is unclear or the scope needs to expand.

Without explicit authorization, do not perform operations that could discard changes, rewrite shared history, or clean resources outside the task. Reuse existing Git identity and authentication settings; confirm before changing them.

## 4. Official Pi Upgrade Workflow

- Confirm the target official version or commit, verify its source, and update provenance records. Keep the upstream snapshot consistent with that source; avoid committing build artifacts or accidentally converting the snapshot into a gitlink.
- Review version differences and check the SDK interfaces this project actually uses and any affected behavior. Describe features based on the target version.
- Prefer implementing adaptations in this project. Explain the reason and obtain confirmation before patching official source code.
- Check and update affected dependencies, build configuration, version metadata, tests, and documentation. Avoid unrelated upgrades.
- When SDK internal interfaces or locking mechanisms change, verify that the adaptation still provides session mutual exclusion and safe failure behavior. Merely relaxing a version check is not compatibility verification.
- Select regressions based on impact, focusing on session recovery, data compatibility, and CLI/RPC lock interoperability. Expand verification for major upgrades or unclear impact, and coordinate joint testing when Web behavior is affected.

## 5. Interface and Session Change Considerations

### Protocol and Security

- Maintain the shared protocol in `packages/agent-contract`. Assess affected clients and capability compatibility when making changes, and preserve accurate error and state semantics.
- Do not unintentionally expand unauthenticated endpoints or file access. cwd is path context, not authorization. Retain necessary path, session identity, and credential validation.

### Sessions and Storage

- Before changing discovery, cwd, storage, or recovery logic, consult `docs/project-session-discovery.md` and assess compatibility with existing sessions and cold recovery.
- Do not implicitly migrate, relocate, or overwrite historical sessions. Define a compatibility or migration plan when storage behavior needs to change.
- Use the target session's path context for session operations. Cold recovery must not depend on a listing cache, and identity conflicts must not silently select the wrong file.
- Ensure mutually exclusive CLI/RPC session writes and state the scope of the locking mechanism. Do not claim unverified multi-process or multi-host safety.

### Tools, Models, and Usage

- Session recovery must not implicitly overwrite existing tool selections. Model resolution must preserve explicit provider/model intent and must not silently resolve ambiguity.
- Preserve the source and meaning of usage and cost data. Do not arbitrarily recalculate authoritative totals or present estimates as actual bills. Handle optional fields according to compatibility conventions.
- Tool calls that fail argument validation must not execute. Clients must be able to identify the error.

## 6. Testing and Candidate Delivery

- Select tests based on the scope and risk of the change, adding regression cases where needed. Use the current `README.md`, relevant `package.json` files, and testing documentation as entry points. Test names, extensions, and directories are not fixed by this file.
- Run the full contract/server suites for Pi upgrades and formal product releases, adding post-installation image checks according to impact. Run relevant checks for ordinary changes; documentation-only changes do not require product tests.
- For permissions, locks, session recovery, or other security boundaries, cover relevant failure paths and necessary runtime-user scenarios.
- Use isolated, deterministic fixtures by default; do not invoke real paid providers. Confirm before using external services or credentials.
- Distinguish production from development dependencies and project from upstream scope in dependency audits. Changes in audit results do not by themselves demonstrate a code fix.
- For image delivery, joint acceptance, or release, record the full image reference, immutable digest, platform, and relevant runtime evidence. Ordinary development tasks need only report relevant verification results. Distinguish local candidates from pushed images; a mutable tag alone does not establish image identity.

## 7. RPC/Web Collaboration

Web is a separate repository. For changes involving both sides, communicate and agree before entering the corresponding development, testing, or acceptance phase. Do not modify the other side's code or expand the task scope without authorization.

1. **Before development:** align on requirements, interface and behavior changes, compatibility scope, responsibilities, and acceptance criteria. Identify confirmed items and open decisions; resolve implementation-blocking disagreements before development.
2. **Before testing:** align on versions, environment, data or fixtures, test scope, and expected results. If an experiment is needed to answer a question, agree on the verification approach first.
3. **Before acceptance:** align on the versions actually delivered by both sides, acceptance scenarios, and evidence requirements. Record image identities and runtime evidence for joint acceptance as described in Section 6.
4. **During changes:** promptly communicate interface differences, blockers, and changes to an agreed approach. Confirm adjustments that affect the other side before implementing them; do not unilaterally change agreements.
5. **After acceptance:** both sides confirm results, unresolved issues, and accepted limitations. For tasks involving both sides, passing one side's tests does not replace joint acceptance.

Communicate through the user or an authorized collaboration channel. This does not implicitly authorize launching other agents. Do not repeatedly ask about already confirmed items. Work confined to one side with no impact on the other does not require confirmation from both sides.

## 8. Release Workflow and Authorization

Obtain release authorization under Section 3. Confirm the version, Git tag, image repository, push targets, and whether to update `test` or `latest`.

1. Update project/server versions and lockfile metadata, the version endpoint, Docker labels, default build tags, deployment templates, verification assertions, and README/provenance documentation. Change the protocol version only when the protocol actually changes.
2. Add `docs/releases/<version>.md` with features, upgrade order, actual verification, digest, and limitations. Do not rewrite historical conclusions.
3. Rerun the Docker build, full tests, and post-installation smoke checks against the final version tree. Rebuilding after a version change produces a new digest; it is not the same image used in earlier candidate browser testing.
4. Review the staged diff, exclude credentials and generated artifacts, and verify upstream provenance. Commit and merge into `main` as authorized. If the remote has changed or a push is rejected, stop and investigate; do not force-push.
5. Create `v<version>` at the exact release commit and push to GitHub. An atomic push may be used to keep main and the tag consistent. Verify the remote references afterward.
6. Apply only the specified Docker tags to the verified image and push each tag explicitly. Check the digest returned by the registry. Do not overwrite other tags without authorization; preserve `test` unless an update is explicitly requested.
7. Report Git and image publication successes and failures separately. If any push fails, do not claim the entire release succeeded.

Current image repository: `registry.aoliyougei.com/aoliyougei/pi-agent-rpc`. Follow the platform and runtime user in `Dockerfile`. The currently verified platform is linux/amd64; do not claim multi-architecture support without verification.

When the release is incompatible with older Web versions, deploy compatible Web first, then RPC, and prepare version/image rollback options. Release authorization does not include production deployment.

## 9. Completion Report

Briefly report changes, actual verification and checks not run, image/commit identities where applicable, remaining risks, and next steps.
