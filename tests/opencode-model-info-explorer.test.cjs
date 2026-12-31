const assert = require('node:assert/strict');
const { test } = require('node:test');
const explorer = require('../plugins/local-model-info/explorer.cjs');
const { DEFAULT_BENCHMARK, matchAnalysis } = explorer;

const aa = (overrides = {}) => ({
  id: 'aa-gpt-5.2',
  slug: 'gpt-5.2',
  name: 'GPT-5.2',
  version: '2026-01',
  creator: 'OpenAI',
  evaluations: { [DEFAULT_BENCHMARK]: 82 },
  speed: 120,
  latency: 0.8,
  costPerTask: 0.04,
  ...overrides,
});

test('matches provider-prefixed and punctuation-variant names while preserving all AA data', () => {
  const record = aa({ slug: 'openai/gpt-5.2', name: 'GPT 5.2' });
  const result = matchAnalysis({
    id: 'gateway/gpt-5.2:batch',
    name: 'GPT 5.2 batch',
    providerID: 'gateway',
    metadata: { canonical_slug: 'openai/gpt-5.2:batch' },
  }, [record]);

  assert.equal(result.record, record);
  assert.match(result.method, /exact|fuzzy|scored/i);
  assert.equal(result.record.evaluations[DEFAULT_BENCHMARK], 82);
  assert.equal(result.record.speed, 120);
  assert.equal(result.record.latency, 0.8);
  assert.equal(result.record.costPerTask, 0.04);
});

test('matches equivalent decimal version spelling without merging a different effort variant', () => {
  const record = aa({ id: 'aa-deepseek', slug: 'deepseek-v3.1', name: 'DeepSeek V3.1' });
  const result = matchAnalysis({ id: 'deepseek-v3-1', name: 'DeepSeek V3-1', providerID: 'p' }, [record]);
  assert.equal(result.record, record);

  const reasoning = aa({ id: 'aa-deepseek-thinking', slug: 'deepseek-v3.1-thinking', name: 'DeepSeek V3.1 Thinking' });
  const noWrongEffort = matchAnalysis({ id: 'deepseek-v3.1', name: 'DeepSeek V3.1', providerID: 'p' }, [reasoning]);
  assert.equal(noWrongEffort, null);
});

test('uses canonical metadata as a strong identity when the display name has a gateway suffix', () => {
  const record = aa({ id: 'aa-claude', slug: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' });
  const result = matchAnalysis({
    id: 'anthropic/claude-sonnet-4-5-20250929',
    name: 'Claude Sonnet 4.5 (Anthropic)',
    providerID: 'proxy',
    metadata: { canonical_slug: 'anthropic/claude-sonnet-4.5' },
  }, [record]);
  assert.equal(result.record, record);
});

test('prefers an exact alias, but rejects ambiguous related fuzzy candidates', () => {
  const exact = aa({ id: 'aa-exact', slug: 'qwen3-32b', name: 'Qwen3 32B' });
  const related = aa({ id: 'aa-related', slug: 'qwen3-32b-instruct', name: 'Qwen3 32B Instruct' });
  assert.equal(matchAnalysis({ id: 'qwen3-32b', name: 'Qwen3 32B', providerID: 'p' }, [exact, related]).record, exact);

  const first = aa({ id: 'aa-1', slug: 'qwen3-32b-chat', name: 'Qwen3 32B Chat' });
  const second = aa({ id: 'aa-2', slug: 'qwen3-32b-instruct', name: 'Qwen3 32B Instruct' });
  const result = matchAnalysis({ id: 'qwen3-32b-preview', name: 'Qwen3 32B Preview', providerID: 'p' }, [first, second]);
  assert.equal(result, null);
});

test('rejects a different model family even when the size and provider words overlap', () => {
  const result = matchAnalysis({ id: 'llama-3.3-70b', name: 'Llama 3.3 70B', providerID: 'p' }, [
    aa({ id: 'aa-qwen', slug: 'qwen3-70b', name: 'Qwen3 70B' }),
  ]);
  assert.equal(result, null);
});

test('does not collapse distinct numeric model versions during fuzzy matching', () => {
  const result = matchAnalysis({ id: 'gateway/gpt-5-pro-latest', name: 'GPT-5 Pro Latest', providerID: 'gateway' }, [
    aa({ id: 'aa-gpt-5-5-pro', slug: 'gpt-5-5-pro', name: 'GPT-5.5 Pro' }),
  ]);
  assert.equal(result, null);
});

test('matches attached family-digit spellings deterministically', () => {
  const gpt5 = aa({ id: 'aa-gpt-5', slug: 'gpt-5', name: 'GPT-5' });
  assert.equal(matchAnalysis({ id: 'gpt5', name: 'GPT5', providerID: 'p' }, [gpt5])?.record, gpt5);

  const qwen = aa({ id: 'aa-qwen3-32b', slug: 'qwen3-32b', name: 'Qwen3 32B' });
  assert.equal(matchAnalysis({ id: 'qwen-3-32b', name: 'Qwen-3 32B', providerID: 'p' }, [qwen])?.record, qwen);

  const gpt4oMini = aa({ id: 'aa-gpt-4o-mini', slug: 'gpt-4o-mini', name: 'GPT-4o Mini' });
  assert.equal(matchAnalysis({ id: 'openai/gpt4o-mini', name: 'GPT4o Mini', providerID: 'p' }, [gpt4oMini])?.record, gpt4oMini);
});

test('matches a version written without the v prefix', () => {
  const record = aa({ id: 'aa-ds', slug: 'deepseek-v3.1', name: 'DeepSeek V3.1' });
  assert.equal(matchAnalysis({ id: 'deepseek-3.1', name: 'DeepSeek 3.1', providerID: 'p' }, [record])?.record, record);
});

test('rejects reversed version numbers that share the same digits', () => {
  const forward = aa({ id: 'aa-gpt-5-2', slug: 'gpt-5.2', name: 'GPT-5.2' });
  const reversed = aa({ id: 'aa-gpt-2-5', slug: 'gpt-2.5', name: 'GPT-2.5' });
  assert.equal(matchAnalysis({ id: 'gpt-2.5', name: 'GPT-2.5', providerID: 'p' }, [forward]), null);
  assert.equal(matchAnalysis({ id: 'gpt-5.2', name: 'GPT-5.2', providerID: 'p' }, [reversed]), null);
});

test('does not match a mini variant to the plain model or vice versa', () => {
  const plain = aa({ id: 'aa-gpt-5', slug: 'gpt-5', name: 'GPT-5' });
  const mini = aa({ id: 'aa-gpt-5-mini', slug: 'gpt-5-mini', name: 'GPT-5 Mini' });
  assert.equal(matchAnalysis({ id: 'gpt-5-mini', name: 'GPT-5 Mini', providerID: 'p' }, [plain]), null);
  assert.equal(matchAnalysis({ id: 'gpt-5', name: 'GPT-5', providerID: 'p' }, [mini]), null);
  assert.equal(matchAnalysis({ id: 'gpt-5-mini', name: 'GPT-5 Mini', providerID: 'p' }, [plain, mini])?.record, mini);
});

test('keeps shared exact aliases ambiguous instead of picking a slug winner', () => {
  const dated = aa({ id: 'aa-dated', slug: 'qwen3-8-max-0803', name: 'Qwen3.8 Max', releaseDate: '2026-08-03' });
  const plain = aa({ id: 'aa-plain', slug: 'qwen3-8-max', name: 'Qwen3.8 Max (0902)', releaseDate: '2026-09-02' });
  assert.equal(matchAnalysis({ id: 'qwen3.8-max', name: 'Qwen3.8 Max', providerID: 'p' }, [dated, plain]), null);
  assert.equal(matchAnalysis({ id: 'qwen3.8-max:batch', name: 'Qwen3.8 Max', providerID: 'p' }, [dated, plain]), null);

  const clone = { ...plain, id: 'aa-clone' };
  assert.equal(matchAnalysis({ id: 'qwen3.8-max', name: 'Qwen3.8 Max', providerID: 'p' }, [plain, clone]), null);
});

test('rejects ambiguous shared aliases across releases', () => {
  const first = aa({ id: 'aa-first', slug: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', releaseDate: '2025-09-29' });
  const second = aa({ id: 'aa-second', slug: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', releaseDate: '2025-10-01' });
  assert.equal(matchAnalysis({ id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', providerID: 'p' }, [first, second]), null);
});

test('strips only finite trailing provider wrappers, retaining effort suffixes', () => {
  const cases = [
    ['openai/gpt-5.6-luna:batch', aa({ id: 'aa-luna', slug: 'gpt-5-6-luna', name: 'GPT-5.6 Luna (Max)' })],
    ['z-ai/glm-5.3-flash:tee', aa({ id: 'aa-glm', slug: 'glm-5-3-flash', name: 'GLM-5.3-Flash (Max)' })],
    ['deepseek/deepseek-v4.1-flash:e2ee', aa({ id: 'aa-ds41', slug: 'deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash (Max)' })],
    ['gemini-3.8-flash@eu', aa({ id: 'aa-g38', slug: 'gemini-3-8-flash', name: 'Gemini 3.8 Flash (High)' })],
    ['gemini-3.8-flash@us', aa({ id: 'aa-g38', slug: 'gemini-3-8-flash', name: 'Gemini 3.8 Flash (High)' })],
    ['gemini-3.8-flash@apac', aa({ id: 'aa-g38', slug: 'gemini-3-8-flash', name: 'Gemini 3.8 Flash (High)' })],
    ['claude-fable-5.1[1m]', aa({ id: 'aa-fable', slug: 'claude-fable-5-1', name: 'Claude Fable 5.1 (Max)' })],
    ['claude-fable-5.1_1m_', aa({ id: 'aa-fable', slug: 'claude-fable-5-1', name: 'Claude Fable 5.1 (Max)' })],
    ['gemini-3.8-flash[aistudio]', aa({ id: 'aa-g38', slug: 'gemini-3-8-flash', name: 'Gemini 3.8 Flash (High)' })],
    ['gemini-3.8-flash_aistudio_', aa({ id: 'aa-g38', slug: 'gemini-3-8-flash', name: 'Gemini 3.8 Flash (High)' })],
    ['claude-haiku-5-5:free[1m]', aa({ id: 'aa-haiku', slug: 'claude-haiku-5-5', name: 'Claude Haiku 5.5 (Max)' })],
  ];
  for (const [id, record] of cases) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [record])?.record, record, id);
  }

  const low = aa({ id: 'aa-sol-low', slug: 'gpt-6-sol-low', name: 'GPT-6 Sol (Low)' });
  const plain = aa({ id: 'aa-sol', slug: 'gpt-6-sol', name: 'GPT-6 Sol (Max)' });
  assert.equal(matchAnalysis({ id: 'gpt-6-sol-low:batch', name: 'GPT-6 Sol Low', providerID: 'p' }, [low])?.record, low);
  assert.equal(matchAnalysis({ id: 'gpt-6-sol-low:batch', name: 'GPT-6 Sol Low', providerID: 'p' }, [plain]), null);
});

test('rejects a conflicting eight-digit date but allows a one-sided date', () => {
  const dated = aa({ id: 'aa-dated', slug: 'claude-sonnet-4-5-20251001', name: 'Claude Sonnet 4.5 20251001' });
  assert.equal(
    matchAnalysis({ id: 'claude-sonnet-4-5-20250929', name: 'Claude Sonnet 4.5', providerID: 'p' }, [dated]),
    null,
  );

  const plain = aa({ id: 'aa-plain', slug: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' });
  assert.equal(
    matchAnalysis({ id: 'claude-sonnet-4-5-20250929', name: 'Claude Sonnet 4.5', providerID: 'p' }, [plain])?.record,
    plain,
  );
});

test('matches verified provider spellings without generalizing their date-like segments', () => {
  const small4 = aa({ id: 'aa-small4', slug: 'mistral-small-4', name: 'Mistral Small 4 (Reasoning)' });
  assert.equal(
    matchAnalysis({ id: 'mistralai/mistral-small-2603', name: 'Mistral Small 2603', providerID: 'p' }, [small4])?.record,
    small4,
  );

  const large4 = aa({ id: 'aa-large4', slug: 'mistral-large-4', name: 'Mistral Large 4 (High)', releaseDate: '2026-10-29' });
  const large4Preview = aa({ id: 'aa-large4p', slug: 'mistral-large-4-preview', name: 'Mistral Large 4 Preview', releaseDate: '2026-10-06' });
  // The -0 spelling conflicts between GA and preview evidence; keep it unresolved.
  assert.equal(
    matchAnalysis({ id: 'mistralai/mistral-large-4-0', name: 'Mistral Large 4.0', providerID: 'p' }, [large4, large4Preview]),
    null,
  );

  const small31 = aa({ id: 'aa-small31', slug: 'mistral-small-3-1', name: 'Mistral Small 3.1' });
  assert.equal(matchAnalysis({ id: 'mistralai/mistral-small-2603', name: 'Mistral Small 2603', providerID: 'p' }, [small31]), null);
});

test('splits an effort label written without a space before its parenthesis', () => {
  const record = aa({ id: 'aa-sol', slug: 'gpt-6-sol', name: 'GPT-6 Sol(Low)' });
  assert.equal(matchAnalysis({ id: 'gpt-6-sol-low', name: 'GPT-6 Sol Low', providerID: 'p' }, [record])?.record, record);
});

test('keeps provider :free wrappers matched to the base configuration', () => {
  const record = aa({ id: 'aa-qwen4', slug: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B', openrouterID: 'qwen/qwen4-35b-a3b' });
  assert.equal(matchAnalysis({ id: 'qwen/qwen4-35b-a3b:free', name: 'Qwen4 35B A3B Free', providerID: 'qwen' }, [record])?.record, record);
});

test('does not match instruct models to the base model', () => {
  const base = aa({ id: 'aa-llama', slug: 'llama-3.3-70b', name: 'Llama 3.3 70B' });
  assert.equal(matchAnalysis({ id: 'llama-3.3-70b-instruct', name: 'Llama 3.3 70B Instruct', providerID: 'p' }, [base]), null);
});

test('an empty provider AA ID falls back, an unresolved nonempty one stays unmatched', () => {
  const record = aa({ id: 'aa-gpt51', slug: 'gpt-5.1', name: 'GPT-5.1' });
  assert.equal(
    matchAnalysis({ id: 'gpt-5.1', name: 'GPT-5.1', providerID: 'p', metadata: { artificial_analysis_id: '' } }, [record])?.record,
    record,
  );
  assert.equal(
    matchAnalysis({ id: 'gpt-5.1', name: 'GPT-5.1', providerID: 'p', metadata: { artificial_analysis_id: 'not-an-aa-id' } }, [record]),
    null,
  );
});

test('matches verified official-release ID equivalents only as a fallback', () => {
  const cases = [
    ['google/gemma-4-31B-it', aa({ id: 'aa-g31', slug: 'gemma-4-31b', name: 'Gemma 4 31B' })],
    ['google/gemma-4-26B-A4B-it', aa({ id: 'aa-g26', slug: 'gemma-4-26b-a4b', name: 'Gemma 4 26B A4B' })],
    ['google/gemma-4-E4B-it', aa({ id: 'aa-ge4', slug: 'gemma-4-e4b', name: 'Gemma 4 E4B' })],
    ['nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16', aa({ id: 'aa-neml', slug: 'nemotron-3-5-lightning', name: 'Nemotron 3.5 Lightning' })],
    ['nemotron-3.5-lightning-30b-a3b:free', aa({ id: 'aa-neml', slug: 'nemotron-3-5-lightning', name: 'Nemotron 3.5 Lightning' })],
    ['nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16', aa({ id: 'aa-nemsv', slug: 'nemotron-3-5-super-vl', name: 'Nemotron 3.5 Super VL' })],
    ['nemotron-3-ultra-550b-a55b', aa({ id: 'aa-nemu', slug: 'nvidia-nemotron-3-ultra-550b-a55b', name: 'Nemotron 3 Ultra 550B A55B' })],
    ['hy4', aa({ id: 'aa-hy4', slug: 'tencent-hy4', name: 'Tencent Hy4' })],
    ['hy4-flash', aa({ id: 'aa-hy4f', slug: 'tencent-hy4-flash', name: 'Tencent Hy4 Flash' })],
    ['liquid/lfm-3-1.7b', aa({ id: 'aa-lfm', slug: 'lfm3-1-7b', name: 'LFM3 1.7B' })],
    ['mistral-small-2603@eu', aa({ id: 'aa-ms4', slug: 'mistral-small-4', name: 'Mistral Small 4 (Reasoning)' })],
  ];
  for (const [id, record] of cases) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [record])?.record, record, id);
  }

  // No generic -it/-pro/date stripping: unrelated equivalents stay unmatched.
  const gemma26 = aa({ id: 'aa-g26', slug: 'gemma-4-26b-a4b', name: 'Gemma 4 26B A4B' });
  assert.equal(matchAnalysis({ id: 'gemma-4-31b-it', name: 'Gemma 4 31B It', providerID: 'p' }, [gemma26]), null);
});

test('rejects extra identity words instead of scoring partial similarity', () => {
  const plain = aa({ id: 'aa-qwen', slug: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B' });
  assert.equal(matchAnalysis({ id: 'qwen4-35b-a3b-uncensored', name: 'Qwen4 35B A3B Uncensored', providerID: 'p' }, [plain]), null);

  const uncensored = aa({ id: 'aa-qwen-u', slug: 'qwen4-35b-a3b-uncensored', name: 'Qwen4 35B A3B Uncensored' });
  assert.equal(matchAnalysis({ id: 'qwen4-35b-a3b-uncensored', name: 'Qwen4 35B A3B Uncensored', providerID: 'p' }, [uncensored])?.record, uncensored);

  const omni = aa({ id: 'aa-nem', slug: 'nemotron-3-nano-omni-30b-a3b', name: 'Nemotron 3 Nano Omni 30B A3B Reasoning' });
  assert.equal(matchAnalysis({ id: 'nemotron-3-nano-30b-a3b', name: 'Nemotron 3 Nano 30B A3B', providerID: 'p' }, [omni]), null);
});

test('a display-name alias cannot erase preview from the slug', () => {
  const record = aa({ id: 'aa-glite', slug: 'gemini-3-1-flash-lite-preview', name: 'Gemini 3.1 Flash-Lite' });
  assert.equal(matchAnalysis({ id: 'gemini-3.1-flash-lite@eu', name: 'Gemini 3.1 Flash-Lite', providerID: 'p' }, [record]), null);
  assert.equal(matchAnalysis({ id: 'google/gemini-3.1-flash-lite-preview', name: 'Gemini 3.1 Flash-Lite Preview', providerID: 'p' }, [record])?.record, record);
});

test('does not reduce a floating latest suffix to the plain edition', () => {
  const plain = aa({ id: 'aa-mistral', slug: 'mistral-large', name: 'Mistral Large' });
  assert.equal(matchAnalysis({ id: 'mistral-large-latest', name: 'Mistral Large Latest', providerID: 'p' }, [plain]), null);

  const latest = aa({ id: 'aa-mistral-latest', slug: 'mistral-large-latest', name: 'Mistral Large Latest' });
  assert.equal(matchAnalysis({ id: 'mistral-large-latest', name: 'Mistral Large Latest', providerID: 'p' }, [latest])?.record, latest);
});

test('matches compact and ISO release dates only on the exact recorded day', () => {
  const nov = aa({ id: 'aa-nov', slug: 'gpt-4o', name: "GPT-4o (Nov '24)", releaseDate: '2024-11-20' });
  const aug = aa({ id: 'aa-aug', slug: 'gpt-4o-2024-08-06', name: "GPT-4o (Aug '24)", releaseDate: '2024-08-06' });
  const may = aa({ id: 'aa-may', slug: 'gpt-4o-2024-05-13', name: "GPT-4o (May '24)", releaseDate: '2024-05-13' });
  const records = [nov, aug, may];
  assert.equal(matchAnalysis({ id: 'gpt-4o-20240806', name: 'GPT-4o', providerID: 'p' }, records)?.record, aug);
  assert.equal(matchAnalysis({ id: 'openai/gpt-4o-2024-11-20', name: 'GPT-4o', providerID: 'p' }, records)?.record, nov);
  assert.equal(matchAnalysis({ id: 'gpt-4o-2024-05-13:batch', name: 'GPT-4o', providerID: 'p' }, records)?.record, may);
  assert.equal(matchAnalysis({ id: 'gpt-4o-2024-05-15', name: 'GPT-4o', providerID: 'p' }, records), null);
});

test('a conflicting slug date blocks the match even through an undated name', () => {
  const record = aa({ id: 'aa-c4', slug: 'claude-4-20251001', name: 'Claude 4', releaseDate: '2025-10-01' });
  assert.equal(matchAnalysis({ id: 'claude-4-20251102', name: 'Claude 4', providerID: 'p' }, [record]), null);
  assert.equal(matchAnalysis({ id: 'claude-4-2025-10-01', name: 'Claude 4', providerID: 'p' }, [record])?.record, record);
});

test('dated snapshot slugs do not absorb bare or differently dated releases', () => {
  const pro = aa({ id: 'aa-dspro', slug: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro 0813 (Max)', releaseDate: '2026-08-13' });
  assert.equal(matchAnalysis({ id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', providerID: 'p' }, [pro]), null);
  assert.equal(matchAnalysis({ id: 'deepseek/deepseek-v4-pro:batch', name: 'DeepSeek V4 Pro', providerID: 'p' }, [pro]), null);
  assert.equal(matchAnalysis({ id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro 0813', providerID: 'p' }, [pro])?.record, pro);
  assert.equal(matchAnalysis({ id: 'deepseek-v4-pro-0411', name: 'DeepSeek V4 Pro 0411', providerID: 'p' }, [pro]), null);

  const flash = aa({ id: 'aa-dsflash', slug: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash 0731 (Max)', releaseDate: '2026-07-31' });
  assert.equal(matchAnalysis({ id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731', providerID: 'p' }, [flash])?.record, flash);
  assert.equal(matchAnalysis({ id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', providerID: 'p' }, [flash]), null);

  const april = aa({ id: 'aa-dsapr', slug: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', releaseDate: '2026-04-01' });
  assert.equal(matchAnalysis({ id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', providerID: 'p' }, [april])?.record, april);
});

test('canonical metadata must agree on ordered version digits', () => {
  const record = aa({ id: 'aa-g25', slug: 'gpt-2.5', name: 'GPT-2.5' });
  assert.equal(
    matchAnalysis({ id: 'gpt-5.2', name: 'GPT-5.2', providerID: 'p', metadata: { canonical_slug: 'gpt-2.5' } }, [record]),
    null,
  );
});

test('matches verified Ergo and Muse Glimmer release equivalents only', () => {
  const ergo = aa({ id: 'aa-ergo', slug: 'amazon-ergo', name: 'Amazon Ergo', releaseDate: '2026-12-01' });
  for (const id of ['amazon/ergo-1.0', 'ergo-1.0', 'amazon-ergo-1.0', 'amazon/ergo-1.0:free']) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [ergo])?.record, ergo, id);
  }
  assert.equal(matchAnalysis({ id: 'amazon/ergo-2.0', name: 'Amazon Ergo 2.0', providerID: 'p' }, [ergo]), null);

  const glimmer = aa({ id: 'aa-glimmer', slug: 'muse-glimmer', name: 'Muse Glimmer (High)', releaseDate: '2026-08-10' });
  for (const id of ['meta/muse-glimmer-30b', 'muse-glimmer-30b']) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [glimmer])?.record, glimmer, id);
  }
  assert.equal(matchAnalysis({ id: 'meta/muse-glimmer-31b', name: 'Muse Glimmer 31B', providerID: 'p' }, [glimmer]), null);
});

test('does not absorb a plain flash record into Flash Next', () => {
  const next = aa({ id: 'aa-fn', slug: 'qwen3-8-flash-next', name: 'Qwen3.8 Flash Next' });
  assert.equal(matchAnalysis({ id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', providerID: 'p' }, [next]), null);
});

test('canonical metadata requires full identity agreement with the provider id', () => {
  const qwen = aa({ id: 'aa-qwen', slug: 'qwen4-35b-a3b', name: 'Qwen4 35B A3B' });
  assert.equal(
    matchAnalysis(
      { id: 'qwen4-35b-a3b-uncensored', name: 'Qwen4 35B A3B Uncensored', providerID: 'p', metadata: { canonical_slug: 'qwen4-35b-a3b' } },
      [qwen],
    ),
    null,
  );

  const astra = aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra (Max)' });
  assert.equal(
    matchAnalysis(
      { id: 'gpt-6.3-astra-latest', name: 'GPT-6.3 Astra Latest', providerID: 'p', metadata: { canonical_slug: 'gpt-6.3-astra' } },
      [astra],
    ),
    null,
  );
});

test('only evidenced routing wrappers are erased, in their verified forms', () => {
  const record = aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra (Max)' });
  for (const id of ['gpt-6.3-astra@free', 'gpt-6.3-astra@batch', 'gpt-6.3-astra:eu', 'gpt-free-6.3-astra', 'gpt-6.3-astra-current', 'gpt-6.3-astra-default']) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [record]), null, id);
  }
  for (const id of ['gpt-6.3-astra@eu', 'gpt-6.3-astra@us', 'gpt-6.3-astra:batch', 'gpt-6.3-astra:free', 'gpt-6.3-astra-free', 'gpt-6.3-astra-api', 'gpt-6.3-astra:free[1m]']) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [record])?.record, record, id);
  }
});

test('ambiguous aliases stay ambiguous after verified wrapper removal', () => {
  const lingA = aa({ id: 'aa-ling-a', slug: 'ling-3-1-flash', name: 'Ling 3.1 Flash 1019', releaseDate: '2026-10-22' });
  const lingB = aa({ id: 'aa-ling-b', slug: 'ling-3-1-flash-1001', name: 'Ling 3.1 Flash', releaseDate: '2026-10-01' });
  assert.equal(matchAnalysis({ id: 'ling-3.1-flash-free', name: 'Ling 3.1 Flash Free', providerID: 'p' }, [lingA, lingB]), null);
  assert.equal(matchAnalysis({ id: 'ling-3.1-flash:batch', name: 'Ling 3.1 Flash', providerID: 'p' }, [lingA, lingB]), null);
  assert.equal(matchAnalysis({ id: 'ling-3.1-flash-free', name: 'Ling 3.1 Flash Free', providerID: 'p' }, [lingA])?.record, lingA);

  const stepA = aa({ id: 'aa-step-a', slug: 'step-3-5-flash', name: 'Step 3.5 Flash 2603', releaseDate: '2026-04-02' });
  const stepB = aa({ id: 'aa-step-b', slug: 'step-3-5-flash-0202', name: 'Step 3.5 Flash', releaseDate: '2026-02-02' });
  assert.equal(matchAnalysis({ id: 'step-3.5-flash:batch', name: 'Step 3.5 Flash', providerID: 'p' }, [stepA, stepB]), null);

  const dsSep = aa({ id: 'aa-ds-sep', slug: 'deepseek-v2-5-sep-2024', name: 'DeepSeek-V2.5', releaseDate: '2024-09-06' });
  const dsDec = aa({ id: 'aa-ds-dec', slug: 'deepseek-v2-5', name: "DeepSeek-V2.5 (Dec '24)", releaseDate: '2024-12-10' });
  assert.equal(matchAnalysis({ id: 'deepseek-v2.5@eu', name: 'DeepSeek V2.5', providerID: 'p' }, [dsSep, dsDec]), null);
});

test('resolves an explicitly linked -fast tier only after a primary miss, with registry provenance', () => {
  const astra = aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra (Max)' });
  const linked = matchAnalysis(
    { id: 'openai/gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast', providerID: 'p', metadata: { canonical_model_id: 'openai/gpt-6.3-astra' } },
    [astra],
  );
  assert.equal(linked?.record, astra);
  assert.match(linked.method, /registry|canonical_model_id/i);
  assert.equal(linked.confidence, 1);

  // Separator-only difference in the decimal core still counts as the same core.
  const claude = aa({ id: 'aa-claude55', slug: 'claude-opus-5-5', name: 'Claude Opus 5.5' });
  assert.equal(
    matchAnalysis(
      { id: 'anthropic/claude-opus-5.5-fast', name: 'Claude Opus 5.5 Fast', providerID: 'p', metadata: { canonical_model_id: 'anthropic/claude-opus-5-5' } },
      [claude],
    )?.record,
    claude,
  );

  // Verified wrappers after the tier do not change the linked core.
  assert.equal(
    matchAnalysis(
      { id: 'gpt-6.3-astra-fast:batch', name: 'GPT-6.3 Astra Fast', providerID: 'p', metadata: { canonical_model_id: 'openai/gpt-6.3-astra' } },
      [astra],
    )?.record,
    astra,
  );

  // No general -fast removal: without an explicit link the tier stays unmatched.
  assert.equal(matchAnalysis({ id: 'openai/gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast', providerID: 'p' }, [astra]), null);

  // Stronger local/provider evidence wins: an exact -fast record beats the link,
  // a known provider AA ID beats the link, and an unknown one stays unresolved.
  const fast = aa({ id: 'aa-astra-fast', slug: 'gpt-6-3-astra-fast', name: 'GPT-6.3 Astra Fast' });
  assert.equal(
    matchAnalysis(
      { id: 'openai/gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast', providerID: 'p', metadata: { canonical_model_id: 'openai/gpt-6.3-astra' } },
      [astra, fast],
    )?.record,
    fast,
  );
  assert.equal(
    matchAnalysis(
      { id: 'openai/gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast', providerID: 'p', metadata: { canonical_model_id: 'openai/gpt-6.3-astra', artificial_analysis_id: 'aa-astra' } },
      [astra, fast],
    )?.record,
    astra,
  );
  assert.equal(
    matchAnalysis(
      { id: 'openai/gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast', providerID: 'p', metadata: { canonical_model_id: 'openai/gpt-6.3-astra', artificial_analysis_id: 'missing-id' } },
      [astra],
    ),
    null,
  );
});

test('rejects registry links that are not the identical -fast core', () => {
  const cases = [
    ['gemini-pro-latest', { canonical_model_id: 'google/gemini-3.1-pro-preview' }, aa({ id: 'aa-gem', slug: 'gemini-3-1-pro-preview', name: 'Gemini 3.1 Pro Preview' })],
    ['deepseek-v3.2-thinking', { canonical_model_id: 'deepseek-v3.2' }, aa({ id: 'aa-ds', slug: 'deepseek-v3-2', name: 'DeepSeek V3.2' })],
    ['gpt-6.2-astra-pro', { canonical_model_id: 'openai/gpt-6.2-astra' }, aa({ id: 'aa-astra62', slug: 'gpt-6-2-astra', name: 'GPT-6.2 Astra' })],
    ['foo-31b-fast', { canonical_model_id: 'foo-30b' }, aa({ id: 'aa-foo30', slug: 'foo-30b', name: 'Foo 30B' })],
    ['gpt-6.3-astra-high-fast', { canonical_model_id: 'openai/gpt-6.3-astra' }, aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra' })],
    ['foo-20250101-fast', { canonical_model_id: 'foo-20250202' }, aa({ id: 'aa-foo-date', slug: 'foo-20250202', name: 'Foo 20250202' })],
    ['gpt-6.3-astra', { canonical_model_id: 'openai/gpt-6.3-astra-high' }, aa({ id: 'aa-astra-high', slug: 'gpt-6-3-astra-high', name: 'GPT-6.3 Astra High' })],
    // Only an actual trailing -fast tier counts; other separators before (or
    // after) "fast" are not the tier, and a -fast self-link is not a plain link.
    ['gpt-6.3-astra:fast', { canonical_model_id: 'openai/gpt-6.3-astra' }, aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra' })],
    ['gpt-6.3-astra_fast', { canonical_model_id: 'openai/gpt-6.3-astra' }, aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra' })],
    ['gpt-6.3-astra-fast-', { canonical_model_id: 'openai/gpt-6.3-astra' }, aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra' })],
    ['openai/gpt-6.3-astra-fast', { canonical_model_id: 'openai/gpt-6.3-astra-fast' }, aa({ id: 'aa-astra', slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra' })],
  ];
  for (const [id, metadata, record] of cases) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p', metadata }, [record]), null, id);
  }
});

test('registry fallback does not break alias ambiguity or collisions', () => {
  const lingA = aa({ id: 'aa-ling-a', slug: 'ling-3-1-flash', name: 'Ling 3.1 Flash 1019', releaseDate: '2026-10-22' });
  const lingB = aa({ id: 'aa-ling-b', slug: 'ling-3-1-flash-1001', name: 'Ling 3.1 Flash', releaseDate: '2026-10-01' });
  const lingFast = { id: 'ling-3.1-flash-fast', name: 'Ling 3.1 Flash Fast', providerID: 'p', metadata: { canonical_model_id: 'ling-3.1-flash' } };
  // The linked core itself is ambiguous, so the fallback must stay unresolved...
  assert.equal(matchAnalysis(lingFast, [lingA, lingB]), null);
  // ...while the same link resolves when the core is unambiguous.
  assert.equal(matchAnalysis(lingFast, [lingA])?.record, lingA);

  // A primary exact collision is not broken by a registry link to a third record.
  const fastA = aa({ id: 'aa-fast-a', slug: 'qwen3-8-max-fast', name: 'Qwen3.8 Max', releaseDate: '2026-09-02' });
  const fastB = aa({ id: 'aa-fast-b', slug: 'qwen3-8-max-0803', name: 'Qwen3.8 Max Fast', releaseDate: '2026-08-03' });
  const base = aa({ id: 'aa-base', slug: 'qwen3-8-max', name: 'Qwen3.8 Max (0902)', releaseDate: '2026-09-02' });
  assert.equal(
    matchAnalysis(
      { id: 'qwen3.8-max-fast', name: 'Qwen3.8 Max Fast', providerID: 'p', metadata: { canonical_model_id: 'qwen3.8-max' } },
      [fastA, fastB, base],
    ),
    null,
  );
});

test('matches only the verified Beam 1.0 release spelling', () => {
  const beam = aa({ id: 'aa-beam', slug: 'reflection-beam', name: 'Reflection Beam', releaseDate: '2026-10-16' });
  for (const id of ['reflection/beam-1.0-501b-a23b', 'beam-1.0-501b-a23b']) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [beam])?.record, beam, id);
  }
  for (const id of ['beam', 'reflection/beam-contributor', 'beam-contributor', 'beam-2.0-501b-a23b', 'beam-1.0-502b-a23b', 'beam-1p0-501b-a23b']) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, [beam]), null, id);
  }
});

test('rankModels computes percentile and rating tiers from measured scores and leaves unscored null', () => {
  const mk = (id, score, extra = {}) => ({
    providerID: 'p',
    id,
    name: id,
    provider: 'P',
    price: { input: 1, output: 2, currency: 'USD', source: 'Provider API', unit: 'per 1M tokens' },
    limit: { context: 128000, output: 8192 },
    variants: [],
    analysis: score === undefined ? undefined : aa({
      id: `aa-${id}`,
      slug: id,
      name: id,
      evaluations: score === null ? {} : { artificial_analysis_intelligence_index: score, ...extra },
    }),
  });
  const ranked = explorer.rankModels([
    mk('top', 95, { artificial_analysis_coding_index: 90 }),
    mk('high', 80),
    mk('mid', 60),
    mk('low', 40),
    mk('bottom', 10),
    mk('matched-unscored', null),
    mk('unmatched', undefined),
  ]);
  const byId = Object.fromEntries(ranked.map(m => [m.id, m]));
  assert.equal(byId.top.rank, 1);
  assert.equal(byId.top.percentile, 100);
  assert.equal(byId.top.ratingTier, 'S');
  assert.equal(byId.high.rank, 2);
  assert.equal(byId.high.percentile, 75);
  assert.equal(byId.high.ratingTier, 'A');
  assert.equal(byId.mid.percentile, 50);
  assert.equal(byId.mid.ratingTier, 'B');
  assert.equal(byId.low.percentile, 25);
  assert.equal(byId.low.ratingTier, 'C');
  assert.equal(byId.bottom.percentile, 0);
  assert.equal(byId.bottom.ratingTier, 'D');
  assert.equal(byId['matched-unscored'].rank, null);
  assert.equal(byId['matched-unscored'].percentile, null);
  assert.equal(byId['matched-unscored'].ratingTier, null);
  assert.equal(byId.unmatched.ratingTier, null);

  assert.deepEqual(explorer.filterModels(ranked, { matched: 'scored' }).map(m => m.id).sort(), ['bottom', 'high', 'low', 'mid', 'top']);
  assert.deepEqual(explorer.filterModels(ranked, { matched: 'unscored' }).map(m => m.id), ['matched-unscored']);
  assert.deepEqual(explorer.filterModels(ranked, { matched: 'no' }).map(m => m.id), ['unmatched']);

  const ratings = explorer.benchmarkRatings(byId.top);
  assert.equal(ratings[0].key, 'artificial_analysis_intelligence_index');
  assert.equal(ratings[1].key, 'artificial_analysis_coding_index');
  assert.equal(ratings[1].score, 90);
});

test('matches newly verified Gemma 3 Instruct, Nemotron 3 Super/Ultra, and Mistral 3 release aliases strictly', () => {
  const records = [
    aa({ id: 'aa-g3-27', slug: 'gemma-3-27b', name: 'Gemma 3 27B Instruct', releaseDate: '2025-03-12' }),
    aa({ id: 'aa-g3-12', slug: 'gemma-3-12b', name: 'Gemma 3 12B Instruct', releaseDate: '2025-03-12' }),
    aa({ id: 'aa-g3-4', slug: 'gemma-3-4b', name: 'Gemma 3 4B Instruct', releaseDate: '2025-03-12' }),
    aa({ id: 'aa-n3-sup', slug: 'nvidia-nemotron-3-super-120b-a12b', name: 'Nemotron 3 Super 120B A12B (Reasoning)', releaseDate: '2026-03-11' }),
    aa({ id: 'aa-n3-ult', slug: 'nvidia-nemotron-3-ultra-550b-a55b', name: 'Nemotron 3 Ultra 550B A55B (Reasoning)', releaseDate: '2026-06-04' }),
    aa({ id: 'aa-ms3', slug: 'mistral-small-3', name: 'Mistral Small 3', releaseDate: '2025-01-30' }),
    aa({ id: 'aa-ms31', slug: 'mistral-small-3-1', name: 'Mistral Small 3.1', releaseDate: '2025-03-17' }),
    aa({ id: 'aa-ms32', slug: 'mistral-small-3-2', name: 'Mistral Small 3.2', releaseDate: '2025-06-20' }),
    aa({ id: 'aa-ml3', slug: 'mistral-large-3', name: 'Mistral Large 3', releaseDate: '2025-12-02' }),
  ];
  const expected = [
    ['google/gemma-3-27b-it', 'aa-g3-27'],
    ['google/gemma-3-12b-it', 'aa-g3-12'],
    ['google/gemma-3-4b-it', 'aa-g3-4'],
    ['nvidia/nemotron-3-super-120b-a12b', 'aa-n3-sup'],
    ['nemotron-3-ultra', 'aa-n3-ult'],
    ['mistral/mistral-small-24b-instruct-2501', 'aa-ms3'],
    ['@cf/mistralai/mistral-small-3.1-24b-instruct', 'aa-ms31'],
    ['mistral/mistral-small-3.2-24b-instruct', 'aa-ms32'],
    ['mistral/mistral-large-2512', 'aa-ml3'],
  ];
  for (const [id, aaId] of expected) {
    assert.equal(matchAnalysis({ id, name: id, providerID: 'p' }, records)?.record.id, aaId, id);
  }
  for (const negative of ['gemma-3-27b-pt', 'mistral-large-2511', 'mistral-small-3.3-24b-instruct', 'nemotron-3-super-70b']) {
    assert.equal(matchAnalysis({ id: negative, name: negative, providerID: 'p' }, records), null, negative);
  }
});

test('applyTaskScoring scores strictly from measured metrics and returns null when primary metric missing', () => {
  const mk = (id, evals, speed, latency, input, output) => ({
    id,
    name: id,
    providerID: 'p',
    provider: 'P',
    price: { input, output, currency: 'USD', source: 'Provider API' },
    limit: { context: 128000, output: 8192 },
    variants: [],
    analysis: aa({ id: `aa-${id}`, slug: id, name: id, evaluations: evals, speed, latency }),
  });
  const coder = mk('coder', { [DEFAULT_BENCHMARK]: 80, artificial_analysis_coding_index: 92 }, 150, 0.5, 2, 6);
  const engCoder = mk('eng-coder', { [DEFAULT_BENCHMARK]: 78, artificial_analysis_coding_index: null, artificial_analysis_engineering_index: 88 }, 120, 0.7, 2, 6);
  const cheap = mk('cheap', { [DEFAULT_BENCHMARK]: 75 }, 80, 1.0, 0, 0);
  const missingSpeed = mk('slow-none', { [DEFAULT_BENCHMARK]: 90 }, null, null, 10, 30);

  const codingScored = explorer.applyTaskScoring([coder, engCoder, cheap], 'coding');
  assert.ok(codingScored[0].smartScore > 80);
  assert.ok(codingScored[1].smartScore > 80); // falls back to artificial_analysis_engineering_index
  assert.equal(codingScored[2].smartScore, null); // missing both coding_index and engineering_index must not be fabricated

  const fastScored = explorer.applyTaskScoring([coder, missingSpeed], 'fast');
  assert.ok(fastScored[0].smartScore > 50);
  assert.equal(fastScored[1].smartScore, null); // missing speed must not be fabricated

  const budgetScored = explorer.applyTaskScoring([coder, cheap, missingSpeed], 'budget');
  assert.ok(budgetScored[1].smartScore > budgetScored[2].smartScore);
});

test('computeParetoFrontier flags only non-dominated (cost, score) models and paretoOnly filter respects it', () => {
  const mk = (id, score, input, output) => ({
    id,
    name: id,
    providerID: 'p',
    provider: 'P',
    price: { input, output, currency: 'USD', source: 'Provider API' },
    limit: { context: 128000, output: 8192 },
    variants: [],
    analysis: aa({ id: `aa-${id}`, slug: id, name: id, evaluations: { [DEFAULT_BENCHMARK]: score } }),
  });
  const freeGood = mk('free-good', 60, 0, 0);
  const dominated = mk('dominated', 55, 5, 10);
  const midBest = mk('mid-best', 80, 2, 6);
  const topBest = mk('top-best', 95, 10, 30);
  const out = explorer.computeParetoFrontier([freeGood, dominated, midBest, topBest], { input: 1000, output: 500, currency: 'USD' });
  const optimalIds = out.filter(m => m.isParetoOptimal).map(m => m.id).sort();
  assert.deepEqual(optimalIds, ['free-good', 'mid-best', 'top-best']);
  const filtered = explorer.filterModels(out, { paretoOnly: true });
  assert.deepEqual(filtered.map(m => m.id).sort(), ['free-good', 'mid-best', 'top-best']);
});

test('groupModelsByCanonical collapses duplicate providers and picks verified/cheapest route first', () => {
  const rec = aa({ id: 'aa-shared', slug: 'shared-1', name: 'Shared 1' });
  const expensive = { id: 'vendor/shared-1', name: 'Shared 1', providerID: 'expensive', provider: 'Expensive', price: { input: 10, output: 20, currency: 'USD' }, limit: {}, variants: [], analysis: rec };
  const cheap = { id: 'shared-1', name: 'Shared 1', providerID: 'cheap', provider: 'Cheap', price: { input: 1, output: 2, currency: 'USD' }, limit: {}, variants: [], analysis: rec };
  const verified = { id: 'shared-1', name: 'Shared 1', providerID: 'verified', provider: 'Verified', price: { input: 3, output: 6, currency: 'USD' }, limit: {}, variants: [], analysis: rec };
  const groups = explorer.groupModelsByCanonical([expensive, cheap, verified], { input: 1000, output: 500, currency: 'USD' }, DEFAULT_BENCHMARK, {
    [explorer.modelRef(expensive)]: { mismatch:'match', label:'Legacy', probability:1 },
    [explorer.modelRef(verified)]: { modelID:verified.id, mismatch:'match', label:verified.id, probability:.96,
      matches:[{model:verified.id,label:verified.id,probability:.96}],provenance:{host:'opencode',route:'c'.repeat(64)},
      evidence:{bankDate:'2026-12-30',bankSize:90,sha256:'a'.repeat(64),covered:true,valid:3,secondLabel:verified.id,secondProbability:.94}},
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].providerCount, 3);
  assert.equal(groups[0].representative.providerID, 'verified');
  assert.deepEqual(groups[0].routes.map(r => r.providerID), ['verified', 'cheap', 'expensive']);
});

test('collectUnmatchedGroups ranks unmatched bare model IDs by provider frequency', () => {
  const m = (providerID, id, matched = false) => ({
    id, name: id, providerID, provider: providerID, price: {}, limit: {}, variants: [],
    ...(matched ? { analysis: aa({ id: `aa-${id}`, slug: id }) } : {}),
  });
  const groups = explorer.collectUnmatchedGroups([
    m('p1', 'org/mystery-x'),
    m('p2', 'mystery-x:free'),
    m('p3', 'mystery-x'),
    m('p1', 'single-y'),
    m('p1', 'known-z', true),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].displayId, 'mystery-x');
  assert.equal(groups[0].providerCount, 3);
  assert.equal(groups[0].models.length, 3);
  assert.equal(groups[1].displayId, 'single-y');
});
