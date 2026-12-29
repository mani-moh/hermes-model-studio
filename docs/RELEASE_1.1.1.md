# Model Studio 1.1.1 verification

Date: 2026-12-29. This patch release contains the provider withdrawal and explicit experimental web-task automation updates after Model Studio 1.1.0.

## Delivered behavior

- Complete provider inventories now disable absent host routes and expose withdrawn historical rows until a later complete refresh restores them. Incomplete or failed inventories do not withdraw models.
- Web tasks have per-task automation state, terms links and fixed official destinations. Assisted handoff copies and opens; experimental mode requires a red Continue anyway confirmation and can fill a visible text box and click a visible send/submit/generate button through the OpenCode browser service.
- Experimental website automation requires an already authenticated user session and never handles OAuth, credentials, cookies, proxy traffic or reply scraping.

## Verification

| Check | Result |
| --- | --- |
| Full OpenCode suite with Codex and leaderboard fixtures | 271 passed, 0 failed, 0 skipped |
| Production build | Passed |
| TypeScript typecheck | Passed |
| Production dependency audit | 0 known vulnerabilities |
| Provider withdrawal regression | Discovered and configured routes pass withdrawal, persistence and restoration checks |
| Web automation bridge | GUI bridge verifies browser service use and submit-button click path |
| Release packaging/import | Passed |

## Boundaries

Website automation is explicitly opt-in per task and requires the user to confirm the site terms and account rules. It is a generic visible-control heuristic, so a site may require manual fallback when its page does not expose compatible controls. No cloud connector, OAuth flow or complete proxy is included.
