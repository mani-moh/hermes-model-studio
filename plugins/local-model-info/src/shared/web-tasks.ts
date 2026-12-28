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
};

export const textLimit = 64_000;
const body = { type: 'string', maxLength: textLimit, minLength: 1 };
const fields = {
  site: { type: 'string', enum: webApps.map(app => app.site) },
  title: { type: 'string', maxLength: 120, minLength: 1 },
  prompt: body,
  id: { type: 'string', maxLength: 36, minLength: 1 },
};
export const webTaskInput = {
  type: 'object',
  properties: { action: { type: 'string', enum: ['list', 'create', 'answer', 'delete'] }, ...fields, answer: body },
  required: ['action'], additionalProperties: false,
};
export const agentTaskInput = {
  ...webTaskInput,
  properties: { action: { type: 'string', enum: ['list', 'create', 'read'] }, ...fields },
};
