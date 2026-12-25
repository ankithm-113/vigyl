/**
 * Incident memory (Month 13, feature 26): "have we seen this before?"
 *
 * The guide asked for SQLite + sqlite-vec and a local embedding model. Both
 * are native dependencies, which this project does not add (board X-4), so
 * the index is a JSON file, <workspace>/.vigyl/incident-index.json (0600,
 * replaced atomically), and search is BM25 over word tokens, in plain JS.
 *
 * Nothing leaves the machine by default. Embeddings are optional and off
 * (incidents.memory.embeddings); even when switched on they are used only if
 * the configured provider offers an embed() call through the llm.ts seam,
 * which neither built-in provider does today. With them off, or unavailable,
 * search is BM25 alone and works offline.
 *
 * Resolving an incident adds it (or replaces its entry).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { cleanIncidentText, writeFileAtomic, type Incident } from './incidents';

export const INCIDENT_INDEX_FILENAME = 'incident-index.json';
export const MAX_INDEXED = 5000;
export const DEFAULT_RESULTS = 5;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const MAX_FIELD = 2000;
const NL = String.fromCharCode(10);

/** Common English words that say nothing about an incident. */
const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have how i if in into is it its ' +
    'me my no not of on or our so than that the their them then there these they this to too us was we were ' +
    'what when where which while who why will with would you your seen before again any some all just also after'
  ).split(' '),
);

const TOKEN_SPLIT = new RegExp('[^a-z0-9]+');

/** Lower case, split on anything but letters and digits, drop stopwords, trim plural/verb endings. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(TOKEN_SPLIT)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

/**
 * A light suffix trim so "connections" finds "connection" and "retrying" finds
 * "retry". Kept to plural s and -ing: anything cleverer splits pairs such as
 * database / databases.
 */
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1);
  }
  return word;
}

export interface IndexedIncident {
  id: string;
  title: string;
  service?: string;
  symptoms: string;
  rootCause: string;
  fix: string;
  resolvedAt: string;
  /** term -> count over every field. */
  terms: Record<string, number>;
  length: number;
  /** Present only when embeddings are on and the provider gave one. */
  embedding?: number[];
}

interface IndexFile {
  version: 1;
  docs: IndexedIncident[];
}

const IndexSchema = z.object({
  version: z.literal(1),
  docs: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      service: z.string().optional(),
      symptoms: z.string(),
      rootCause: z.string(),
      fix: z.string(),
      resolvedAt: z.string(),
      terms: z.record(z.string(), z.number()),
      length: z.number(),
      embedding: z.array(z.number()).optional(),
    }),
  ),
});

/** What a provider must offer for optional embeddings. Neither built-in provider does yet. */
export interface EmbeddingCapable {
  embed(texts: readonly string[]): Promise<number[][]>;
}

export function canEmbed(provider: unknown): provider is EmbeddingCapable {
  return typeof (provider as { embed?: unknown } | null | undefined)?.embed === 'function';
}

export interface SimilarMatch {
  id: string;
  title: string;
  service?: string;
  score: number;
  /** Matched terms, strongest first, and the fields they were in. */
  why: string;
  rootCause: string;
  fix: string;
  resolvedAt: string;
}

export interface IncidentMemoryOptions {
  /** The workspace's .vigyl directory. */
  stateDir: string;
  /** Off by default (incidents.memory.embeddings). */
  embeddings?: boolean;
  /** Used only when embeddings are on and it can embed. */
  provider?: unknown;
}

/** The text one incident contributes: what it looked like, why, and how it was fixed. */
export function incidentSymptoms(incident: Incident): string {
  if (incident.symptoms !== undefined) return incident.symptoms;
  // No symptoms written down: what was noted and alerted while it was open.
  return incident.events
    .filter((event) => event.kind === 'note' || event.kind === 'alert')
    .map((event) => event.text)
    .join(NL);
}

export class IncidentMemory {
  readonly file: string;
  private readonly embeddings: boolean;
  private readonly provider: unknown;

  constructor(options: IncidentMemoryOptions) {
    this.file = path.join(options.stateDir, INCIDENT_INDEX_FILENAME);
    this.embeddings = options.embeddings === true;
    this.provider = options.provider;
  }

  /** True only when embeddings are switched on AND the provider can make them. */
  get usesEmbeddings(): boolean {
    return this.embeddings && canEmbed(this.provider);
  }

  load(): IndexedIncident[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    try {
      const parsed = IndexSchema.safeParse(JSON.parse(raw));
      return parsed.success ? (parsed.data.docs as IndexedIncident[]) : [];
    } catch {
      return [];
    }
  }

  private save(docs: readonly IndexedIncident[]): void {
    const body: IndexFile = { version: 1, docs: [...docs] };
    writeFileAtomic(this.file, JSON.stringify(body) + NL);
  }

  /** Add or replace one incident. Embeds it only when embeddings are on and available. */
  async add(incident: Incident): Promise<IndexedIncident> {
    const doc: IndexedIncident = {
      id: incident.id,
      title: cleanIncidentText(incident.title, MAX_FIELD),
      ...(incident.service === undefined ? {} : { service: incident.service }),
      symptoms: cleanIncidentText(incidentSymptoms(incident), MAX_FIELD),
      rootCause: cleanIncidentText(incident.rootCause ?? '', MAX_FIELD),
      fix: cleanIncidentText(incident.fix ?? '', MAX_FIELD),
      resolvedAt: incident.resolvedAt ?? new Date().toISOString(),
      terms: {},
      length: 0,
    };
    const tokens = tokenize([doc.title, doc.service ?? '', doc.symptoms, doc.rootCause, doc.fix].join(' '));
    for (const token of tokens) doc.terms[token] = (doc.terms[token] ?? 0) + 1;
    doc.length = tokens.length;
    if (this.usesEmbeddings) {
      try {
        const [vector] = await (this.provider as EmbeddingCapable).embed([documentText(doc)]);
        if (Array.isArray(vector) && vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
          doc.embedding = vector;
        }
      } catch {
        // BM25 still finds it; the embedding is a bonus.
      }
    }
    const docs = this.load().filter((existing) => existing.id !== doc.id);
    docs.push(doc);
    this.save(docs.slice(-MAX_INDEXED));
    return doc;
  }

  /** Correct an indexed incident's title, root cause or fix (part 3, feature 149). Re-indexes its terms. */
  update(id: string, fields: { title?: string; rootCause?: string; fix?: string }): IndexedIncident | undefined {
    const docs = this.load();
    const doc = docs.find((entry) => entry.id === id);
    if (doc === undefined) return undefined;
    if (fields.title !== undefined) doc.title = cleanIncidentText(fields.title, MAX_FIELD);
    if (fields.rootCause !== undefined) doc.rootCause = cleanIncidentText(fields.rootCause, MAX_FIELD);
    if (fields.fix !== undefined) doc.fix = cleanIncidentText(fields.fix, MAX_FIELD);
    const tokens = tokenize([doc.title, doc.service ?? '', doc.symptoms, doc.rootCause, doc.fix].join(' '));
    doc.terms = {};
    for (const token of tokens) doc.terms[token] = (doc.terms[token] ?? 0) + 1;
    doc.length = tokens.length;
    // The text changed, so an old embedding no longer describes it.
    delete doc.embedding;
    this.save(docs);
    return doc;
  }

  remove(id: string): boolean {
    const docs = this.load();
    const kept = docs.filter((doc) => doc.id !== id);
    if (kept.length === docs.length) return false;
    this.save(kept);
    return true;
  }

  /** The best matches for a description, strongest first, with why each matched. */
  async search(text: string, limit = DEFAULT_RESULTS): Promise<SimilarMatch[]> {
    const docs = this.load();
    const query = [...new Set(tokenize(text))];
    if (docs.length === 0 || query.length === 0) return [];
    const scored = bm25(docs, query);
    if (this.usesEmbeddings && docs.some((doc) => doc.embedding !== undefined)) {
      try {
        const [vector] = await (this.provider as EmbeddingCapable).embed([text]);
        if (Array.isArray(vector)) {
          const top = Math.max(...scored.map((entry) => entry.score), 1);
          for (const entry of scored) {
            const similarity = entry.doc.embedding === undefined ? 0 : cosine(vector, entry.doc.embedding);
            if (similarity > 0) {
              // Scaled to the BM25 range so neither drowns the other.
              entry.score += similarity * top;
              entry.reasons.push('meaning ' + similarity.toFixed(2));
            }
          }
        }
      } catch {
        // BM25 alone.
      }
    }
    return scored
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.doc.resolvedAt.localeCompare(a.doc.resolvedAt))
      .slice(0, Math.max(1, Math.min(limit, 20)))
      .map((entry) => ({
        id: entry.doc.id,
        title: entry.doc.title,
        ...(entry.doc.service === undefined ? {} : { service: entry.doc.service }),
        score: Math.round(entry.score * 100) / 100,
        why: entry.reasons.join('; '),
        rootCause: entry.doc.rootCause,
        fix: entry.doc.fix,
        resolvedAt: entry.doc.resolvedAt,
      }));
  }
}

function documentText(doc: IndexedIncident): string {
  return [doc.title, doc.symptoms, doc.rootCause, doc.fix].filter((part) => part !== '').join(NL);
}

interface Scored {
  doc: IndexedIncident;
  score: number;
  reasons: string[];
}

/** Which of a doc's fields a term came from, for the "why". */
function fieldsWith(doc: IndexedIncident, term: string): string[] {
  const fields: Array<[string, string]> = [
    ['title', doc.title],
    ['service', doc.service ?? ''],
    ['symptoms', doc.symptoms],
    ['root cause', doc.rootCause],
    ['fix', doc.fix],
  ];
  return fields.filter(([, value]) => tokenize(value).includes(term)).map(([name]) => name);
}

/** Okapi BM25 (k1 1.2, b 0.75) with the non-negative idf. Exported for tests. */
export function bm25(docs: readonly IndexedIncident[], query: readonly string[]): Scored[] {
  const count = docs.length;
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, count) || 1;
  const frequency = new Map<string, number>();
  for (const term of query) frequency.set(term, docs.filter((doc) => (doc.terms[term] ?? 0) > 0).length);
  return docs.map((doc) => {
    let score = 0;
    const parts: Array<{ term: string; value: number }> = [];
    for (const term of query) {
      const tf = doc.terms[term] ?? 0;
      if (tf === 0) continue;
      const n = frequency.get(term) ?? 0;
      const idf = Math.log(1 + (count - n + 0.5) / (n + 0.5));
      const value = (idf * tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / average));
      score += value;
      parts.push({ term, value });
    }
    parts.sort((a, b) => b.value - a.value);
    const reasons =
      parts.length === 0
        ? []
        : ['matched ' + parts.slice(0, 6).map((part) => '"' + part.term + '" (' + fieldsWith(doc, part.term).join(', ') + ')').join(', ')];
    return { doc, score, reasons };
  });
}

function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index++) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** One block per match for chat and the terminal. */
export function formatMatches(matches: readonly SimilarMatch[]): string {
  if (matches.length === 0) return 'No similar past incidents in the local index.';
  return matches
    .map((match, index) =>
      [
        index + 1 + '. ' + match.id + '  score ' + match.score.toFixed(2) + '  ' + match.title + (match.service === undefined ? '' : ' [' + match.service + ']'),
        '   why: ' + (match.why === '' ? 'n/a' : match.why),
        ...(match.rootCause === '' ? [] : ['   root cause: ' + match.rootCause]),
        ...(match.fix === '' ? [] : ['   fix: ' + match.fix]),
      ].join(NL),
    )
    .join(NL);
}
