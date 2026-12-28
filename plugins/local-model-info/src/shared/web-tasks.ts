export const webApps = [
  { site: 'gemini', label: 'Gemini app', url: 'https://gemini.google.com/app' },
  { site: 'muse', label: 'Meta Muse', url: 'https://muse.ai/' },
  { site: 'aistudio', label: 'Google AI Studio web', url: 'https://aistudio.google.com/' },
  { site: 'chatgpt', label: 'ChatGPT Free', url: 'https://chatgpt.com/' },
  { site: 'other', label: 'Other site (open manually)', url: '' },
] as const;

export type WebTask = {
  id: string;
  site: typeof webApps[number]['site'];
  title: string;
  prompt: string;
  answer?: string;
  approval?: { assignment: string; expires: number };
  proposal?: { id: string; text: string };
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
    action: { type: 'string', enum: ['list', 'create', 'answer', 'delete', 'approve', 'revoke', 'accept', 'discard'] },
    ...fields, answer: body, proposalID: fields.id, context,
  },
  required: ['action'], additionalProperties: false,
};
export const agentTaskInput = {
  ...webTaskInput,
  properties: { action: { type: 'string', enum: ['list', 'create', 'read'] }, ...fields, context },
};
