# Task 1 report: Match real catalog aliases

Status: DONE
Base: 908017a
Commits (local only):
- abf2d01 test: cover real AA alias spellings, wrappers and date conflicts
- 467442c fix: match real AA catalog aliases deterministically

## Scope preserved

`matchAnalysis(model, records, precomputed?)`, `buildAAIndex(records)`, explicit
AA ID precedence, index reuse across rows, and match evidence in `method` are
unchanged in shape. No changes to profile state, ranking groups, routes, costs,
verification, or provider choices. `dist/` is gitignored; only scoped files were
committed (`explorer.ts`, explorer test, audit script). No new dependencies, no
deployments/server changes, no inference.

## RED

Baseline at 908017a: 29 AA + explorer tests passing (6 + 23). Appended 14 tests
to `tests/opencode-model-info-explorer.test.cjs`, ran against existing built
output: 10 pass / 9 fail. Failing: attached family-digit spellings, missing `v`
prefix, reversed version numbers (wrongly matched), slug-vs-name exact collision,
trailing wrappers, conflicting date8 (wrongly matched), Mistral verified
spellings, missing-space `(Low)`, empty explicit AA ID fallback. Committed tests
only as abf2d01.

## Implementation (explorer.ts, minimal indexed fix)

All rules are deterministic identity normalization applied inside the existing
indexed fuzzy stage; the original exact-alias stage still runs first and is
unchanged except for the slug tie-break below. No display-name-only matching, no
score derivation from other versions, no generic date/suffix stripping.

1. Ordered numeric sequence (`numberSig` is now the in-order digit sequence
   instead of sorted counts): `gpt-5.2` no longer fuzzy-matches `gpt-2.5`.
   Word reordering (`Claude 4.5 Sonnet` vs `claude-sonnet-4.5`) still matches
   because digit order is preserved.
2. Letter/digit chunk splitting (`gpt5`→`gpt,5`; `4o`→`4,o`; `32b`→`32,b`;
   `v3`→`3`): attached spellings equal hyphenated ones without merging distinct
   numbers (`gpt-51` ≠ `gpt-5.1` still).
3. Finite trailing wrappers only, stripped repeatedly at the end of the id
   suffix: `:batch`, `:tee`, `:e2ee`, `:free`, `@eu/@us/@apac`, `[1m]`,
   `[aistudio]`/`[aistuidio]` (observed typo), `_1m_`, `_aistudio_`/`_aistuidio_`.
   Wrapper inventory verified against the actual snapshot ids (119 `@region`,
   65 `:batch`, 26 `:tee`, 12 `:e2ee`, bracket/underscore forms). Effort
   suffixes (`:thinking`, `-low/-high`) are retained and still discriminating.
4. Date8 handling: 8-digit tokens stay out of identity tokens (existing trusted
   one-sided-date behavior preserved) but are compared when both sides have
   them — conflicting dates reject in fuzzy scoring and in the canonical-slug
   gate; a one-sided date still matches.
5. Parentheses become separators in `normalizeName`, so `GPT-6 Sol(Low)` splits
   as `…sol-low` (missing-space-before-`(high)` case); leading/trailing `-`
   trimmed.
6. Variant tokens extended with `lite`, `mini`, `nano`, `pro`, `ultra` so
   mini/lite/pro tiers can never be absorbed into the plain model by fuzzy
   scoring (both-sides-equal still matches).
7. Trailing `.0` version token dropped when preceded by a digit
   (`mistral-large-4-0` ≡ `mistral-large-4`); `ling-3-0-flash` unaffected
   (zero is not trailing).
8. Unique slug-exact tie-break: when several records collide on exact aliases,
   a single record whose normalized slug equals the model identity wins
   (fixes AA dated siblings sharing display names, e.g. `ling-3-1-flash` vs
   `ling-3-1-flash-1001` named "Ling 3.1 Flash", `qwen3-8-max` vs
   `qwen3-8-max-0803`). Duplicate slug+name clones still return null.
9. Short verified alias list (fallback identity only, after exact stage;
   normalizes both `nvidia/NVIDIA-…-BF16` HF forms and snapshot forms):
   `mistral-small-2603`→`mistral-small-4`, `gemma-4-{31b,26b-a4b,e4b}-it`→
   `gemma-4-{31b,26b-a4b,e4b}`, `nemotron-3-5-lightning-30b-a3b[-bf16]`→
   `nemotron-3-5-lightning`, `nemotron-3-5-super-vl-120b-a12b[-bf16]`→
   `nemotron-3-5-super-vl`, `nemotron-3-ultra-550b-a55b[-bf16]`→
   `nvidia-nemotron-3-ultra-550b-a55b`, `hy4[-flash]`→`tencent-hy4[-flash]`,
   `lfm-3-1-7b`→`lfm3-1-7b`. No generic `-it`/params/date/`-pro` removal;
   `mistral-large-4-preview` has no alias and stays distinct from Large 4.
10. Empty-string explicit AA ID now falls back to normal matching; a nonempty
    unresolved provider AA ID still returns null (unranked), as before.

Also fixed `scripts/audit-aa-matching.mjs` import (named ESM import from the
CJS bundle crashes on Node 24; now default-imports and destructures).

## GREEN evidence

- `npm run build --prefix plugins/local-model-info` — OK.
- `npm run typecheck --prefix plugins/local-model-info` — clean.
- `node --test tests/opencode-model-info-explorer.test.cjs
  tests/opencode-model-explorer.test.cjs tests/opencode-aa.test.mjs` —
  43 pass / 0 fail (29 baseline assertions retained unweakened + 14 new).
- `node scripts/audit-aa-matching.mjs` — 16/16 PASS (9 matched, 7 rejected as
  expected). Positive and negative controls unchanged.

## Measured before/after (same snapshots)

Real AA baseline (800 records) × Hermes ID-only snapshot (4193 models),
measured with the worker's `measure.mjs` against this worktree's matcher:

| | Before (908017a build) | After (467442c build) |
|---|---|---|
| Matched | 2023 (48.25%) | 2364 (56.38%) |
| Matched with score | 903 | 1132 |
| Exact method | 1809 | 1832 |
| Fuzzy method | 214 | 532 |
| Distinct AA matched | 242 | 247 |

Set diff of matched (provider,id): **+341 gained, 0 lost, 0 changed target.**
Sampled gained matches all have confidence 1.0 (token-identical after
deterministic normalization) — wrapper cases (`:batch/:tee/:e2ee/@eu/[1m]`)
236, slug tie-break (ling/qwen dated siblings), verified aliases
(mistral-small-2603→mistral-small-4 ×9, gemma-4-31b-it ×13,
nemotron-3.5-lightning-30b-a3b ×8, lfm-3-1.7b ×7, hy4/hy4-flash).

## Concerns / skipped

- Provider tier words beyond the finite verified set (`-fast`, `-highspeed`,
  `-ultraspeed`, `-uncensored`, `-economy`, trailing MMDD like `-0731`/`-0803`
  in catalog ids) intentionally remain unmatched — treating them as wrappers
  would be the sweeping guess the brief forbids.
- `mistral-large-2512` and other YYMM-stamped ids have no verified alias and
  remain unmatched (no date decoding).
- Chunk splitting makes `lfm-3-1.7b` fuzzy-equal to `lfm3-1-7b` even without
  the alias entry; the explicit alias is belt-and-braces for that verified pair.
- Baseline measurement uses ID-only catalog rows (no metadata), so canonical/
  explicit-ID paths are covered by unit tests, not by the 4193-row measurement.
- The two pre-existing untracked docs in the worktree root were left untouched.
