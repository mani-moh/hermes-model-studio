# Hermes-first Model Studio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Make Hermes the primary product and delivery path while retaining unsupported OpenCode legacy mode.

**Architecture:** Keep shared Studio code and the native Python service. Isolate legacy entry points and build outputs from Hermes defaults. Diagnose theme failures on Hermes before changing shared styles.

**Tech Stack:** Python native backend, existing Solid/TypeScript frontend, bundled Node core, existing build scripts and GitHub CI.

**Spec:** docs/superpowers/specs/2026-12-12-hermes-first-design.md

## Global Constraints

- Preserve current uncommitted fixes, private data, configuration, history, and unrelated documents.
- Retain OpenCode as unsupported legacy mode; no OpenCode installed acceptance or product repair.
- No paid inference, automatic verification, real migration, scheduled-writer handoff, merge, or release publication.
- Preserve published v1.0.0 and Git history. Keep v1.1.0 unpublished and PR #2 draft while Hermes blockers remain.
- Prefer existing helpers and commands; do not rename shared source trees merely for branding.

## Review Focus

- Hermes light/dark appearance and portal inheritance must keep dialog and native options readable (Phase 1).
- A native build must not require or produce the legacy embed (Phase 2).
- Inventory-only configured models must retain metadata and editable canonical routes, and reject unknown models (Phase 3).
- Search acceptance must observe the actual matching row and avoid hidden/covered controls (Phase 3).
- Repository rename must preserve tracking/history and remove stale current links without rewriting historical evidence (Phase 4).

### Phase 1: Diagnose and repair Hermes colors

**Files:** `plugins/local-model-info/src/hermes/frontend.tsx`, `src/gui/styles/studio.css` under that plugin, `tests/hermes-gui.test.cjs`, `scripts/check-hermes-installed.js`.
**Interface:** Existing Hermes contribution adapter and shared `data-theme`/`--ms-*` styles; no new product API.

- [ ] Inspect Hermes DOM computed colors, appearance state, portal roots, installed bundle, and screenshot conditions. Record the actual cause.
- [ ] Add a focused failing regression for the confirmed cause, using the existing GUI harness or a browser self-check for computed CSS.
- [ ] Apply the smallest theme correction; preserve native host appearance and opaque readable backgrounds.
- [ ] Run focused GUI tests and native build; install matching frontend safely and check Hermes light/dark appearance. Record unavailable native Desktop separately.
- [ ] Review and commit intended Phase 1 files only.

### Phase 2: Make native Hermes build and docs primary

**Files:** `scripts/build-hermes.mjs`, `plugins/local-model-info/package.json`, existing packaging script/tests, `.github/workflows/verify.yml`, `README.md`, `CONTRIBUTING.md`, `docs/INSTALL_HERMES.md`, legacy installation docs.
**Interface:** Default documented build/package emits Hermes; explicit legacy command retains previous OpenCode build/embed behavior.

- [ ] Inspect all build/package callers and tests. Add a failing native-build boundary regression: Hermes must not invoke the OpenCode GUI embed builder.
- [ ] Separate embed build from native build; expose explicit legacy commands and make default build native. Keep shared artifacts needed by tests.
- [ ] Lead docs and CI with Hermes, label legacy support, and remove embedded-tab acceptance from Hermes gates. Check package smoke coverage for default and explicit legacy outputs.
- [ ] Run native build, relevant package tests, shared typecheck and regressions. Review and commit the phase.

### Phase 3: Finish pending native fixes and installed acceptance

**Files:** `plugins/hermes-model-studio/studio/service.py`, `tests/test_hermes_service.py`, pending portal/harness tests, `scripts/check-hermes-installed.js`, `docs/HERMES_VERIFICATION.md`.
**Interface:** Existing canonical `custom:<key>` provider identity, `modelEndpointSet`, catalog, and route-bound verification contract.

- [ ] Review existing uncommitted inventory/portal fixes and failing-test evidence; preserve provenance and unknown-model rejection.
- [ ] Diagnose installed search using input value, filters, rows, and catalog state. Correct the cause or acceptance assumption and add the smallest useful regression.
- [ ] Install matching backend/frontend using backups and established gateway procedure; verify editable inventory route without generation or changing persistent endpoint choice.
- [ ] Run Node suite, Python backend tests, typecheck, native build and package/hash checks. Record routing admission and unavailable Desktop/OAuth as unresolved rather than passed.
- [ ] Review and commit phase; remove task-created diagnostics, restore proxy state, and stop the temporary tunnel safely.

### Phase 4: Reorient GitHub and publish development evidence

**Files:** Current docs/project metadata and local remote configuration; existing GitHub repository description, issue #1 and draft PR #2.
**Interface:** Same repository history/tracking under `mani-moh/hermes-model-studio`.

- [ ] Check repository permissions/name availability, rename the existing repo and update origin; verify issue #1, PR #2 and v1.0.0 remain accessible.
- [ ] Update current repository links and identity; leave historical release evidence immutable. Update issue/PR around native Hermes outcomes and blockers.
- [ ] Push intended commits, inspect CI results, and record evidence. Keep PR draft and do not release.
- [ ] Final diff/status review: unrelated documents untouched, legacy mode clearly unsupported, no credentials or diagnostics included.

## Execution record

- Owner approved design and requested phase-by-phase execution. Implement inline; report phase results and proceed within authorized scope.
- Plan self-review: all design sections covered; repository title/slug uses the approved recommendation; exact theme implementation depends on observed Hermes cause.
