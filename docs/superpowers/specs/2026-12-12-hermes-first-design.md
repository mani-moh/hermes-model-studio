# Hermes-first Model Studio

Status: approved by owner; execute phase by phase.

## Intent

Model Studio is a Hermes product. Hermes Desktop and hosted Webapp define behavior, appearance, installation, and release acceptance. The owner explicitly retains OpenCode as unsupported legacy mode. Preserve current features, private configuration, stored preferences, endpoint choices, and verification history.

## Approaches and decision

1. Remove OpenCode entirely: simplest long-term scope, but the owner declined this option.
2. Make Hermes primary and retain unsupported legacy mode: selected by the owner. Keep useful shared implementation and legacy entry points without letting legacy integration determine Hermes behavior or release requirements.
3. Maintain equal support: rejected because the owner no longer wants OpenCode development.

## Product and repository

- Public title: Model Studio for Hermes. Proposed GitHub slug: `mani-moh/hermes-model-studio`, preserving the existing repository, issues, PRs, tags, and published release history.
- Lead README, repository description, installation, contributing guidance, and current development instructions with Hermes. Clearly link unsupported legacy mode separately.
- Update current internal repository links and local remotes after the rename. Preserve historical evidence and published v1.0.0 assets unchanged.
- Rewrite issue #1 and draft PR #2 around Hermes delivery and remaining Hermes blockers. Keep the PR draft and v1.1.0 unpublished until required acceptance passes.

## Code and build boundaries

- Reuse existing shared catalog, provider, scoring, verification, and UI code. Avoid wholesale directory renaming or framework rewrites merely for branding.
- Make the default documented build and packaging path produce the native Hermes backend/frontend without building the OpenCode embed. Today `scripts/build-hermes.mjs` also builds that embed; separate this dependency.
- Retain OpenCode adapters, embed, and explicit legacy build/package commands. Label their mode unsupported; no new OpenCode product work or installed OpenCode acceptance.
- Shared correctness and security regressions remain relevant regardless of historical test filenames. Separate Hermes release requirements from optional legacy build checks.
- The existing optional `opencode-local` delegation remains explicit legacy functionality, outside default Hermes setup.

## Hermes appearance repair

- Resume the reported color failure on the real Hermes surface. Earlier observations from the OpenCode dialog do not establish its cause or validate a Hermes fix.
- Trace Hermes theme selection, shared styles, host tokens, portal inheritance, and computed menu/dialog colors before editing.
- Use Hermes appearance as the authority for native surfaces, with readable opaque panel/menu backgrounds and correct light/dark foreground contrast. Preserve accessibility and existing controls.
- Verify both themes and visible controls on hosted Hermes, and native Desktop when available. Any unavailable surface remains explicitly unverified.

## Functional and delivery constraints

- Preserve model browsing/filtering/ranking, favorites, comparison/CSV, costs, provider management/discovery, endpoint modes, reasoning variants, manual checks/history, style enrollment, Artificial Analysis, settings, inspector, panels, shortcuts, and composer controls.
- Automatic free-model verification remains removed. Automatic endpoint detection adds no requests or generated tokens. Do not send paid inference during this transition.
- Finish the pending inventory-provider identity repair and installed search diagnosis against Hermes. Preserve exact session/profile/workspace/route targeting and verification provenance.
- Hermes routing admission remains a real blocker: retaining experimental compatibility code does not make the forbidden core overrides supported.
- The OpenCode embed Refresh issue ceases to be a Hermes release gate. Direct Hermes connectivity, native Desktop, and Webapp acceptance still matter.
- Do not alter the scheduled provider writer, apply real migration, or rewrite credentials as part of repository reorientation.
- Remove only task-created temporary diagnostics and restore temporary proxy/tunnel changes safely; leave user changes and unrelated documents intact.

## Verification and order

1. Diagnose and repair the Hermes colors, with a focused regression and actual Hermes evidence.
2. Reorient repository identity, docs, build/package defaults, and CI boundaries; preserve explicit legacy entry points.
3. Install and verify matching Hermes frontend/backend fixes, diagnose installed search, and document remaining Hermes limitations.
4. Run appropriate shared/frontend/backend tests, typechecks, native build, package/hash checks, and diff review. Push intended changes and update existing GitHub tracking.

Success means Hermes is the clear default throughout the repository and native delivery path, the reported theme failure has a verified Hermes outcome, and unsupported legacy code cannot be mistaken for an actively supported target. This transition cannot by itself resolve missing upstream Hermes routing hooks; disclose that remaining blocker.

## Implementation discretion

The implementer chooses the smallest compatible commands, file edits, theme mapping, and CI split after inspecting callers. No dependency additions or broad shared-source moves solely for naming. No merge or new release publication is included.
