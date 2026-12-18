# Review fixes report

Status: DONE. Both findings confirmed and resolved. Starting HEAD was `1d946065fedac7e32ac3f53748d9165de8abb49b`. Phase 3 behavior was preserved. Concurrent parent-session commits `5aa8d0c` and `0564bdc` changed server discovery/tests during this work; these were not my edits or commits.

## Finding 1: viewport positioning

Confirmed cause: Composer captured only the button's top/left coordinates, always anchored above it, and applied an unrelated `60vh` height limit. No resize/scroll listener invalidated the captured position.

Changed files:
- `plugins/local-model-info/src/hermes/frontend.tsx`: choose the side with more room, cap the border-box height to both 60% of the viewport and available space with an 8px outer vertical margin, close on viewport resize or outside scrolling, and preserve internal scrolling. Event listeners are removed on close/disposal.
- `tests/hermes-gui-harness.cjs`: expose a window event target and nonzero viewport dimensions.
- `tests/hermes-gui.test.cjs`: one focused regression covering top/bottom nonzero anchors, a 240px viewport, scroll/resize invalidation, internal scrolling and listener disposal.

RED command: `node --test --test-name-pattern="composer verification fits" tests/hermes-gui.test.cjs`

Before implementation: 1 failed; `Near the top edge the controls must open below the button`, actual `undefined`, expected `134px`. The fixture button rectangle was left=40, top=100, width=100, height=28 in an 800px viewport.

GREEN command: `node --test tests/hermes-gui.test.cjs`

After implementation: 23 passed, 0 failed. The short viewport explicitly verifies a 98px height cap rather than an unrestricted 60vh panel.

Commit: `275730fd5d7ec583a2d8afef2b2be3f6087c3694` — Keep Hermes verification popover within available viewport space.

## Finding 2: native-build boundary regression

Confirmed gap: packaging tests did not execute the native build and could not detect reintroducing embed construction. The production native build itself already excluded it, so no permanent build-script change was needed.

Changed file: `tests/hermes-release.test.mjs`. The new regression executes a copy of the real `scripts/build-hermes.mjs` in an isolated fixture, substitutes local compiler stubs, and places a throwing marker at the OpenCode GUI builder module boundary. It checks that the legacy builder was not loaded, no embed bundle was produced, and the native frontend/contract outputs were generated. Existing archive tests remain intact. No dependencies are installed.

RED command: `node --test --test-name-pattern="native build never" tests/hermes-release.test.mjs`

For mutation evidence, temporarily appended `await import("./build-legacy-embed.mjs");` to the native build. The test failed, 0 passed/1 failed, with `Native build invoked the legacy OpenCode embed builder` at the fixture's `@opencode/plugin/dist/gui/vite.js`. Removed that temporary mutation completely; `scripts/build-hermes.mjs` has no final diff.

GREEN command: `node --test tests/hermes-release.test.mjs`

After mutation removal: 5 passed, 0 failed, including both native packaging tests and the extracted real package smoke test.

Commit: `db1bd92fc68ab34e2fdbaa33092e0dde8d6b1bb5` — Guard native Hermes build against legacy embed invocation.

## Local browser evidence

Command: `node scripts/create-hermes-browser-check.mjs`. Opened `tests/artifacts/hermes-native/index.html` through the local in-app browser. Mounted the real rebuilt Composer using the existing synthetic SDK fixture into a clipped fixed container. All operations used local files and synthetic data; generation call count was 0. Closed the fixture tab afterward.

At viewport 1000x700, the real trigger rectangle was left=134.3125, top=100, width=85.65625, height=24. The menu bounds were left=134.3125, top=130, width=282, height=110.0625. `document.elementFromPoint` hit checks passed for Close, Run both, CCFP and Open Studio. Clicking Close removed the menu.

With synthetic 600px-tall content and a trigger near the right edge:
- Top anchor: trigger top=100/bottom=124; menu left=700/right=997/top=130/bottom=550, height=420.
- Bottom anchor: trigger top=644/bottom=668; menu left=700/right=997/top=218/bottom=638, height=420.
- Both stayed inside the viewport; Close passed its hit check; scrolling the menu 200px kept it open. An exploratory assertion requiring an 8px horizontal margin failed because the existing horizontal placement leaves 3px in this case; the actual viewport containment assertion passed. Horizontal placement was not changed.
- Outside-scroll and resize event checks closed the menu. The short-viewport height calculation is covered by the synthetic regression; no physical window resize or native Hermes installation was performed.

## Final verification and self-review

Exact commands and relevant output:

1. `npm run build --prefix plugins/local-model-info` — exit 0; Vite transformed 35 modules and emitted `desktop/plugin.js`, 494.83 kB, gzip 116.65 kB. Repeated after the concurrent server discovery fix so final server artifacts match current source.
2. `npm run typecheck --prefix plugins/local-model-info` — exit 0; `tsc -p tsconfig.json --noEmit`.
3. `node --test tests/hermes-core.test.mjs tests/hermes-gui.test.cjs tests/hermes-gui-cancellation.test.cjs tests/hermes-release.test.mjs` — 52 passed, 0 failed.
4. `node --test tests/hermes-core.test.mjs tests/hermes-gui.test.cjs tests/hermes-gui-cancellation.test.cjs tests/hermes-release.test.mjs tests/opencode-model-*.test.mjs tests/opencode-aa.test.mjs tests/opencode-model-explorer.test.cjs tests/opencode-model-info-explorer.test.cjs` — final run: 122 passed, 0 failed. An earlier run before rebuilding the concurrent discovery fix reported 115 passed/6 failed: the parent `free-route discovery inherits only missing limits and respects route restrictions` and its `missing exact route`, `namespaced route`, `remote context bounds inherited limits`, `exact context bounds inherited limits`, and `remote output bounds inherited input` cases. All now pass, including the concurrently added `exact input bounds inherited output` case.
5. `git diff --check -- plugins/local-model-info/src/hermes/frontend.tsx tests/hermes-gui-harness.cjs tests/hermes-gui.test.cjs tests/hermes-release.test.mjs` — exit 0, no whitespace errors.
6. `Get-FileHash plugins/hermes-model-studio/desktop/plugin.js -Algorithm SHA256` — `4beaa2897e49d9a1579794542d2b5df5d8da67b34090d9017e1eed1cc4c76e4e` after both native builds.

Self-review traced Composer's caller through `mountHermesSurface`, reviewed the conditional listener lifetime and internal-scroll exception, checked border-box height accounting, verified the regression's legacy-module tripwire with a deliberate failing mutation, and reviewed both staged diffs before committing. No new dependency, product API, inference, migration, installation, remote-service call, publication, push, or subagent was used. User documentation changes and concurrent server work were not staged in these commits. Generated build/browser artifacts remain ignored and were not committed.

Limits: no installed Hermes Desktop/Webapp acceptance run or physical resize; browser evidence uses the real frontend with a synthetic host. The build boundary fixture stubs compilers; the separate real native build verifies their actual integration. Python-wide and unsupported legacy suites were outside this review-fix verification scope.
