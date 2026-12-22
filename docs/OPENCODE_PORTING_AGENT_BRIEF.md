# OpenCode Desktop Porting Agent — Mission Brief

## Mission
Maintain feature parity by porting the current Hermes Model Studio experience into OpenCode Desktop and keeping the OpenCode implementation aligned with upstream OpenCode Desktop updates. First task: audit the current Hermes plugin and OpenCode surface, identify the authoritative OpenCode host SDK/version, then implement and verify the highest-value missing parity items against the current upstream desktop version.

## Repository and starting references
- Primary repository: `/home/ubuntu/projects/hermes-model-studio`; check `git status`, branch and latest commits first.
- Existing OpenCode integration sources/builds are under `plugins/local-model-info/` and the root OpenCode-related integration files. Do not mistake a Hermes build artifact for the OpenCode source or vice versa.
- `docs/HERMES_PORT.md` is a historic port spec/progress ledger; `docs/HERMES_VERIFICATION.md` and `docs/STUDIO_DEV_GUIDE.md` describe current Hermes surfaces and verification. Validate all dated version statements against current installed/upstream code.
- OpenCode on the user's Windows PC is separate from this Linux workspace. Only access it when explicitly requested and use `device="user"`; honor approval prompts and never silently switch to a server-side copy.

## First task: current parity and upstream compatibility
1. Inventory current Hermes plugin features and the OpenCode Desktop feature surface at its installed/latest version. Record exact version, source paths, API changes, and evidence; do not infer from old port docs.
2. Build a feature parity table with `Hermes feature | OpenCode implementation | gap | test/evidence | priority`.
3. Select the most impactful, bounded missing/incompatible feature, explain why, and implement it with a regression test first (observe the test fail before code).
4. Keep Hermes and OpenCode host adapters separate where APIs differ; share pure model logic/types only when it avoids duplication without coupling runtime APIs.
5. Run OpenCode build/typecheck and targeted tests, plus Hermes regression tests if shared code changed. Review and report actual version, diff, tests, and unresolved gaps.
6. Do not claim completion from an audit alone. The first task is a working, tested port/update, not merely a plan.

## Ongoing update duty
For each OpenCode Desktop update, compare upstream SDK and renderer APIs, run compatibility checks, adapt the port, and document version-specific changes. Do not schedule or run paid inference in tests. Never alter the user's Windows installation without explicit request/approval. Use a clean isolated worktree and do not overwrite unrelated changes.

## Safety and delivery
- No secrets, auth state, captured conversations or `.env` in repo/task output.
- No force-push or history rewrite. Existing repo publication authorization applies only to verified Model Studio changes; inspect exact diff and CI before publication.
- Treat OpenCode Desktop and Hermes Desktop as separate targets. Verify installed bundles on the target device before claiming deployment.
- Report `PASS`, `ISSUES`, or `BLOCKED`, with exact version, paths, test commands/results, and remaining gaps.
