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
const sha256K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
type Fields = Record<string, unknown>;

const rotr = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

function sha256Fallback(data: Uint8Array): string {
  const bitLength = data.length * 8;
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(words[i - 15], 7) ^ rotr(words[i - 15], 18) ^ (words[i - 15] >>> 3);
      const s1 = rotr(words[i - 2], 17) ^ rotr(words[i - 2], 19) ^ (words[i - 2] >>> 10);
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + sha256K[i] + words[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(word => word.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(input: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
    return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return sha256Fallback(bytes);
}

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
  const bytes = await file.arrayBuffer();
  check(bytes.byteLength === parquetSize, error);
  const hash = await sha256Hex(bytes);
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
