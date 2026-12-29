export const webApps = [
  { site: 'gemini', label: 'Gemini app', url: 'https://gemini.google.com/app', termsURL: 'https://support.google.com/gemini/answer/16275805', mode: 'connector', automationPolicy: 'experimental-submit' },
  { site: 'muse', label: 'Meta Muse', url: 'https://muse.ai/', termsURL: 'https://platform.muse.ai/terms', mode: 'connector', automationPolicy: 'experimental-submit' },
  { site: 'aistudio', label: 'Google AI Studio', url: 'https://aistudio.google.com/', termsURL: 'https://ai.google.dev/gemini-api/terms', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com/', termsURL: 'https://openai.com/policies/terms-of-use', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'claude', label: 'Claude', url: 'https://claude.ai/new', termsURL: 'https://www.anthropic.com/legal/consumer-terms', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'perplexity', label: 'Perplexity', url: 'https://www.perplexity.ai/', termsURL: 'https://www.perplexity.ai/hub/legal/terms-of-service', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'poe', label: 'Poe', url: 'https://poe.com/', termsURL: 'https://poe.com/terms_of_use', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'copilot', label: 'Microsoft Copilot', url: 'https://copilot.microsoft.com/', termsURL: 'https://www.microsoft.com/servicesagreement', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'huggingface', label: 'HuggingChat', url: 'https://huggingface.co/chat/', termsURL: 'https://huggingface.co/terms-of-service', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'grok', label: 'Grok', url: 'https://grok.com/', termsURL: 'https://x.ai/legal/terms-of-service', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'deepseek', label: 'DeepSeek', url: 'https://chat.deepseek.com/', termsURL: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'mistral', label: 'Le Chat', url: 'https://chat.mistral.ai/chat', termsURL: 'https://mistral.ai/terms', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'qwen', label: 'Qwen Chat', url: 'https://chat.qwen.ai/', termsURL: 'https://qwen.ai/terms', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'notebooklm', label: 'NotebookLM', url: 'https://notebooklm.google.com/', termsURL: 'https://policies.google.com/terms', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'you', label: 'You.com', url: 'https://you.com/', termsURL: 'https://you.com/legal/terms-of-service', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'phind', label: 'Phind', url: 'https://www.phind.com/', termsURL: 'https://www.phind.com/terms', mode: 'manual', automationPolicy: 'experimental-submit' },
  { site: 'other', label: 'Other site (open manually)', url: '', termsURL: '', mode: 'manual', automationPolicy: 'manual-only' },
] as const;

export type WebTask = {
  id: string;
  site: typeof webApps[number]['site'];
  title: string;
  prompt: string;
  answer?: string;
  approval?: { assignment: string; expires: number };
  proposal?: { id: string; text: string };
  automation?: 'off' | 'assist' | 'experimental-submit';
};

export type WebTaskContext = {
  summary?: string;
  constraints?: string;
  expectedOutput?: string;
  excerpts?: Array<{ path: string; text: string }>;
};

// Keep the draft counter and the exact text reviewed before sharing in sync.
export function formatWebPrompt(prompt: string, context?: WebTaskContext): string {
  if (!context) return prompt;
  const parts = [prompt];
  if (context.summary) parts.push(`Project summary:\n${context.summary}`);
  if (context.constraints) parts.push(`Constraints:\n${context.constraints}`);
  if (context.expectedOutput) parts.push(`Expected output:\n${context.expectedOutput}`);
  if (context.excerpts?.length) {
    const excerpts = context.excerpts.map(({ path, text }) => `--- ${path} ---\n${text}`);
    parts.push(`Selected public excerpts:\n${excerpts.join('\n')}`);
  }
  return parts.join('\n\n');
}

export function supportsConnector(site: string): site is 'gemini' | 'muse' {
  return site === 'gemini' || site === 'muse';
}

export const textLimit = 64_000;
const body = { type: 'string', maxLength: textLimit, minLength: 1 };
const context = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: body,
    constraints: body,
    expectedOutput: body,
    excerpts: {
      type: 'array', maxItems: 20,
      items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', maxLength: 256, minLength: 1 }, text: body }, required: ['path', 'text'] },
    },
  },
};
const fields = {
  site: { type: 'string', enum: webApps.map(app => app.site) },
  title: { type: 'string', maxLength: 120, minLength: 1 },
  prompt: body,
  id: { type: 'string', maxLength: 36, minLength: 1 },
};
export const webTaskInput = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'create', 'answer', 'delete', 'approve', 'revoke', 'accept', 'discard', 'handoff', 'automation'] },
    ...fields, answer: body, proposalID: fields.id, context, automation: { type: 'string', enum: ['off', 'assist', 'experimental-submit'] },
  },
  required: ['action'], additionalProperties: false,
};
export const agentTaskInput = {
  ...webTaskInput,
  properties: { action: { type: 'string', enum: ['list', 'create', 'read', 'handoff'] }, ...fields, context, automation: { type: 'string', enum: ['off', 'assist', 'experimental-submit'] } },
};
