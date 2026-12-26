import { parquetReadObjects } from 'hyparquet';
import Papa from 'papaparse';

export interface Leaderboard {
  label: string;
  rows: Array<{ id: string; scores: Record<string, number> }>;
  indexes: Array<{ key: string; label: string; count: number }>;
}

const maxRows = 10_000;
const maxColumns = 96;
const maxIndexes = 32;
const parquetSize = 1_109_997;
const parquetHash = 'f13a7061e63133bc8745d89f8c7a56148584940ede22d3b27e21cad1e078dca5';
const openScores = ['Average ⬆️', 'IFEval', 'BBH', 'MATH Lvl 5', 'GPQA', 'MUSR', 'MMLU-PRO'];
const liveScores = ['long_agentic', 'reasoning', 'coding', 'browser', 'data_analysis', 'research', 'design'];
type Fields = Record<string, unknown>;

function check(ok: unknown, message = 'Invalid leaderboard data.'): asserts ok {
  if (!ok) throw new Error(message);
}

function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safe(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && value.trim() === value
    && !/[<>\p{Cc}\p{Cf}]/u.test(value) && !Object.hasOwn(Object.prototype, value);
}

function unflagged(value: unknown): boolean {
  return value == null || value === false || value === 0 || (typeof value === 'string' && /^(false|0)?$/i.test(value.trim()));
}

function numericScore(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return;
    value = Number(text);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
}

async function openLlm(file: File) {
  const error = 'Only the supported Hugging Face Open LLM Leaderboard Parquet snapshot can be imported.';
  check(file.size === parquetSize, error);
  const bytes = await file.arrayBuffer();
  check(globalThis.crypto?.subtle, 'Parquet verification requires Web Crypto.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  check(hash === parquetHash, error);
  const rows = await parquetReadObjects({ file: bytes, columns: ['fullname', 'Flagged', ...openScores] });
  check(rows.length === 4576, error);
  return rows;
}

function csv(text: string): Fields[] {
  const rows: Fields[] = [];
  let headers: string[] = [];
  // Parse arrays so even malicious or duplicate headers are checked before becoming keys.
  Papa.parse<string[]>(text, {
    delimiter: ',', skipEmptyLines: true,
    step({ data, errors }) {
      check(!errors.length, 'Malformed CSV.');
      if (!headers.length) {
        check(data.length <= maxColumns, 'Too many columns.');
        headers = data.map(name => name.trim());
        check(headers.every(name => safe(name, 80)) && new Set(headers.map(name => name.toLowerCase())).size === headers.length,
          'Invalid or repeated CSV header.');
      } else {
        check(data.length === headers.length, 'Inconsistent CSV row length.');
        check(rows.length < maxRows, 'Too many rows.');
        rows.push(Object.fromEntries(headers.map((name, i) => [name, data[i]])));
      }
    },
  });
  return rows;
}

function json(text: string): unknown {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('Malformed leaderboard JSON.'); }
  if (!record(value)) return value;
  if (Array.isArray(value.rows)) {
    // Hugging Face datasets-server wraps each row with its position and truncation metadata.
    return value.rows.map(item => record(item) && record(item.row) ? item.row : item);
  }
  return value.data;
}

export async function parseLeaderboard(file: File): Promise<Leaderboard> {
  check(file.size > 0 && file.size <= 8 * 1024 * 1024, 'Choose a nonempty leaderboard up to 8 MiB.');
  const format = /\.(csv|json|parquet)$/i.exec(file.name)?.[1].toLowerCase();
  check(format, 'Choose a CSV, JSON or Open LLM Parquet file.');
  let input: unknown;
  if (format === 'parquet') input = await openLlm(file);
  else {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    input = format === 'csv' ? csv(text) : json(text);
  }
  check(Array.isArray(input) && input.length && input.length <= maxRows, 'Expected 1–10,000 leaderboard rows.');
  const columns = new Set<string>();
  for (const item of input) {
    check(record(item));
    for (const name of Object.keys(item)) {
      check(safe(name, 80), 'Invalid leaderboard column.');
      columns.add(name);
      check(columns.size <= maxColumns, 'Too many columns.');
    }
  }
  const stem = file.name.slice(0, -format.length - 1).trim();
  const open = columns.has('fullname') && openScores.some(name => columns.has(name));
  const live = /^livebench(?:\b|_)/i.test(stem) || liveScores.every(name => columns.has(name));
  const label = open ? 'Open LLM' : live ? 'LiveBench' : stem;
  check(safe(label, 80), 'Invalid leaderboard filename.');
  const names = open ? openScores : [...columns].filter(name => !/^(model|fullname|flagged|id|rank|row_idx)$/i.test(name));
  const candidates = new Map<string, Leaderboard['rows'][number] | null>();
  const metrics = new Map<string, string>();
  for (const item of input as Fields[]) {
    if (!unflagged(item.Flagged) || !unflagged(item.flagged)) continue;
    const raw = item.fullname ?? item.model ?? item.Model;
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!safe(id, 256)) continue;
    const identity = id.toLowerCase();
    if (candidates.has(identity)) {
      candidates.set(identity, null); // Never select an arbitrary evaluation of the same model.
      continue;
    }
    const scores: Record<string, number> = {};
    for (const name of names) {
      const score = numericScore(item[name]);
      if (score === undefined) continue;
      const title = name === 'Average ⬆️' ? 'Average' : name.replace(/_/g, ' ').trim().replace(/^./, c => c.toUpperCase());
      check(safe(title, 80), 'Invalid score column.');
      const key = `external:${label} · ${title}`;
      check(!metrics.has(key) || metrics.get(key) === name, 'Ambiguous score columns.');
      metrics.set(key, name);
      check(metrics.size <= maxIndexes, 'Choose at most 32 score columns.');
      scores[key] = score;
    }
    candidates.set(identity, Object.keys(scores).length ? { id, scores } : null);
  }
  const rows = [...candidates.values()].filter(row => row !== null);
  return assemble(label, rows);
}

function assemble(label: string, rows: Leaderboard['rows']): Leaderboard {
  check(rows.length, 'No unique, unflagged models with numeric scores. Use model or fullname and a score column.');
  const counts = new Map<string, number>();
  let keyLength = 0;
  for (const row of rows) {
    for (const key of Object.keys(row.scores)) {
      keyLength += key.length;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const indexes = Array.from(counts, ([key, count]) => ({ key, label: key.slice('external:'.length), count }));
  const board = { label, rows, indexes };
  check(keyLength < 4_000_000 && new TextEncoder().encode(JSON.stringify(board)).length < 4_000_000,
    'Leaderboard too large to store. Choose fewer columns.');
  return board;
}

export function validateLeaderboard(value: unknown): Leaderboard {
  check(record(value) && safe(value.label, 80) && Array.isArray(value.rows) && value.rows.length <= maxRows);
  const prefix = `external:${value.label} · `;
  const seen = new Set<string>();
  const metrics = new Set<string>();
  const rows = value.rows.map(row => {
    check(record(row) && safe(row.id, 256) && record(row.scores));
    const identity = row.id.toLowerCase();
    check(!seen.has(identity));
    seen.add(identity);
    const scores: Record<string, number> = {};
    for (const [key, score] of Object.entries(row.scores)) {
      check(key.startsWith(prefix) && safe(key.slice(prefix.length), 80) && typeof score === 'number' && Number.isFinite(score));
      metrics.add(key);
      check(metrics.size <= maxIndexes);
      scores[key] = score;
    }
    check(Object.keys(scores).length);
    return { id: row.id, scores };
  });
  // Stored labels and counts are derived, not trusted.
  return assemble(value.label, rows);
}
