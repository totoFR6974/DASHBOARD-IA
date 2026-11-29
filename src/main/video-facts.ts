// Module Vidéo : extraction de FAITS en deux passes, sans Electron ni réseau (tout est testé hors ligne par selftest-video.ts).
//
//  Passe 1 : la transcription est découpée en morceaux de 2 à 3 min (ou par chapitre YouTube) ; pour chacun, le modèle
//            sort uniquement des faits en JSON { t, type, fait, valeurs, importance } (texte lu à l'écran compris),
//            puis un 2e appel (« compléments ») ajoute ce que le premier a oublié ; les deux relevés sont réunis sans doublon.
//  Passe 2 : on garde les faits d'importance ≥ 3 (≥ 2 pour un réglage ou un avertissement), on retire les doublons, puis le
//            modèle les range par étape et rédige la fiche. Les tableaux (chiffres clés), les passages sources et les
//            « autres points » (faits importants que la rédaction a oubliés) sont écrits par le code, à partir des faits :
//            il ne peut donc ni inventer ni arrondir un chiffre, ni laisser tomber un fait important.
import { formatTime, parseTimestamp } from './video-time';
import type { Paragraph, VideoMeta } from './video';
import { cleanFactText, dedupeBullets, filterActions, fixTimestamps, isDetailFact, numberTokens, parseScreenTables, renderScreenTable, sameFigure, sanitizeComparisons, stripInventedCurrency, stripUnsupportedCause, tableNumbers, titleClaimLine, uncoveredFacts, type ScreenTable, type TimedSource } from './video-checks';

// ---------- Réglages ----------

/** Version du format des faits ET de leurs consignes : la changer invalide le cache des faits (facts.json). */
export const FACTS_VERSION = 11;
/** Version de la fiche : une fiche d’une version plus ancienne n’est plus reprise du cache (elle est recalculée). À augmenter aussi quand FACTS_VERSION, FRAMES_VERSION ou les consignes de la passe 2 changent. */
export const FICHE_VERSION = 11;
/** Importance minimale (1 à 5) des faits gardés pour la fiche. */
export const MIN_IMPORTANCE = 3;
/** Un réglage ou un avertissement noté 2 (« détail ») est quand même gardé : on ne perd pas une valeur à saisir ni un piège. */
export const MIN_IMPORTANCE_BY_TYPE: Record<string, number> = { reglage: 2, avertissement: 2 };
/** Durée visée d'un morceau de la passe 1 : de 2 à 3 minutes (secondes). Moins de texte par appel, donc moins d'oublis du modèle. */
export const CHUNK_MIN_SECONDS = 120;
export const CHUNK_MAX_SECONDS = 180;
/** Un chapitre YouTube plus court que ça est rattaché au suivant (secondes). */
export const CHAPTER_MIN_SECONDS = 60;
/** Taille maximale du texte d'un morceau (caractères) : une parole très dense est coupée plus tôt. */
export const CHUNK_MAX_CHARS = 6000;
/** Un morceau a au moins ce nombre de caractères de parole pour avoir une deuxième extraction (compléments) ; en dessous, un seul passage suffit. */
export const MIN_CHARS_FOR_SECOND_EXTRACTION = 500;
/** Contextes essayés dans l'ordre (tokens) : le premier qui tient dans la mémoire vidéo est gardé. */
export const CTX_LEVELS = [16384, 12288, 8192, 4096];
/** Nombre de lignes du tableau « Indicateurs et valeurs » de la fiche ; le reste va dans le bloc repliable « Tous les chiffres ». */
export const MAX_KEY_FIGURES = 14;
/** Longueur maximale de la réponse de chaque appel (tokens, num_predict). */
export const FACTS_PREDICT = 3000;
export const SYNTH_PREDICT = 3500;
export const SYNTH_PREDICT_THINK = 9000;
/** Estimation prudente du nombre de tokens d'un texte (caractères ÷ 3 : français, anglais et chiffres). */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 3);

// ---------- Faits ----------

export const FACT_TYPES = ['chiffre', 'reglage', 'methode', 'conseil', 'avertissement', 'anecdote'] as const;
export type FactType = (typeof FACT_TYPES)[number];

/** Étapes d'un projet, telles que la passe 1 les range (identifiant → titre de la fiche ; « autre » = sans étape). */
export const STAGE_IDS = ['concept', 'developpement', 'lancement', 'pub', 'mises_a_jour', 'revenus', 'autre'] as const;
export type StageId = (typeof STAGE_IDS)[number];
export const STAGE_TITLES: Record<StageId, string> = { concept: 'Concept', developpement: 'Développement', lancement: 'Lancement', pub: 'Pub', mises_a_jour: 'Mises à jour', revenus: 'Revenus', autre: 'Autre' };

export interface Fact {
  /** Horodatage « m:ss » (ou « h:mm:ss »). */
  t: string;
  /** Le même, en secondes. */
  sec: number;
  type: FactType;
  fait: string;
  valeurs: string[];
  /** 1 (anecdotique) à 5 (indispensable). */
  importance: number;
  /** Étape du projet à laquelle se rattache le fait (absente si le modèle ne l'a pas donnée). */
  etape?: StageId;
}

/** Schéma JSON imposé à Ollama (sorties structurées) pour la passe 1. */
export const FACTS_SCHEMA = {
  type: 'object',
  properties: {
    faits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          t: { type: 'string' },
          type: { type: 'string', enum: [...FACT_TYPES] },
          fait: { type: 'string' },
          valeurs: { type: 'array', items: { type: 'string' } },
          importance: { type: 'integer' },
          etape: { type: 'string', enum: [...STAGE_IDS] },
        },
        required: ['t', 'type', 'fait', 'valeurs', 'importance', 'etape'],
      },
    },
  },
  required: ['faits'],
} as const;

const plain = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

function asType(raw: unknown): FactType {
  const v = plain(String(raw ?? '')).replace(/[^a-z]/g, '');
  const hit = FACT_TYPES.find((t) => t === v);
  if (hit) return hit;
  if (v.startsWith('chiffre') || v.startsWith('nombre') || v.startsWith('stat') || v.startsWith('metri')) return 'chiffre';
  if (v.startsWith('regl') || v.startsWith('param') || v.startsWith('setting')) return 'reglage';
  if (v.startsWith('meth') || v.startsWith('proc') || v.startsWith('etape')) return 'methode';
  if (v.startsWith('avert') || v.startsWith('piege') || v.startsWith('attention') || v.startsWith('warn')) return 'avertissement';
  if (v.startsWith('anec') || v.startsWith('histoire')) return 'anecdote';
  return 'conseil';
}

/** Un objet JSON quelconque (réponse du modèle) → fait propre, ou null s'il est inutilisable. */
export function normalizeFact(o: unknown, window?: { start: number; end: number }): Fact | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  const fait = String(r.fait ?? r.fact ?? '').replace(/\s+/g, ' ').trim();
  if (fait.length < 6) return null;
  let sec = typeof r.t === 'number' ? r.t : parseTimestamp(String(r.t ?? '').replace(/[[\]\s]/g, ''));
  // Un horodatage absent ou hors du morceau lu est faux : on retombe sur le début du morceau (jamais un instant inventé).
  if (!Number.isFinite(sec) || (window && (sec < window.start - 5 || sec > window.end + 5))) sec = window ? window.start : 0;
  const vraw = Array.isArray(r.valeurs) ? r.valeurs : typeof r.valeurs === 'string' || typeof r.valeurs === 'number' ? String(r.valeurs).split(/\s*;\s*/) : [];
  const valeurs = [...new Set(vraw.map((v) => String(v ?? '').replace(/\s+/g, ' ').trim()).filter((v) => v && !/^(?:aucune?|n\/a|none)$/i.test(v)))].slice(0, 8);
  const imp = Math.round(Number(r.importance));
  const et = plain(String(r.etape ?? r.stage ?? '')).replace(/[^a-z]/g, '');
  const etape = STAGE_IDS.find((s) => s.replace(/_/g, '') === et);
  return { t: formatTime(sec), sec: Math.floor(sec), type: asType(r.type), fait, valeurs, importance: Number.isFinite(imp) ? Math.max(1, Math.min(5, imp)) : 3, ...(etape && etape !== 'autre' ? { etape } : {}) };
}

/** Objets { … } complets d'un texte JSON éventuellement TRONQUÉ (réponse coupée en plein milieu). */
function salvageObjects(text: string): unknown[] {
  const out: unknown[] = [];
  const start = text.indexOf('[');
  if (start < 0) return out;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let from = -1;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') {
      if (depth === 0) from = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0 && from >= 0) {
        try {
          out.push(JSON.parse(text.slice(from, i + 1)));
        } catch {
          /* objet abîmé : ignoré */
        }
        from = -1;
      }
      if (depth < 0) break;
    }
  }
  return out;
}

/**
 * Réponse de la passe 1 → faits. Tolère : réflexion <think>, clôtures ```json, objet { faits: [...] } ou tableau nu,
 * JSON tronqué ou malformé (on récupère les faits complets, `partial` = true).
 */
export function parseFacts(raw: string, window?: { start: number; end: number }): { facts: Fact[]; partial: boolean } {
  const text = String(raw ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*<\/think>/i, '')
    .replace(/```(?:json)?/gi, '')
    .trim();
  let items: unknown[] | null = null;
  let partial = false;
  try {
    const j: unknown = JSON.parse(text);
    if (Array.isArray(j)) items = j;
    else if (j && typeof j === 'object') {
      const o = j as Record<string, unknown>;
      const arr = o.faits ?? o.facts ?? Object.values(o).find(Array.isArray);
      if (Array.isArray(arr)) items = arr;
    }
  } catch {
    /* tronqué ou malformé : on récupère ce qui est complet */
  }
  if (!items) {
    items = salvageObjects(text);
    partial = true;
  }
  const facts = items.map((o) => normalizeFact(o, window)).filter((f): f is Fact => !!f);
  return { facts, partial };
}

// ---------- Filtre et doublons ----------

const words = (s: string): Set<string> => new Set(plain(s).replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 3));

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}

/** Les nombres d'un texte, sans séparateurs (« 13,483 » → « 13483 »). */
export function numberKeys(s: string): string[] {
  // « 1 300 » (espace simple ou insécable) et « 1,300 » désignent le même nombre.
  const t = s.replace(/(\d)[   ](?=\d{3}(?!\d))/g, '$1');
  return [...new Set((t.match(/\d[\d.,]*\d|\d/g) ?? []).map((n) => n.replace(/[.,]/g, '')))];
}

const factNumbers = (f: Fact): string[] => numberKeys(`${f.valeurs.join(' ')} ${f.fait}`);

function sameFact(a: Fact, b: Fact): boolean {
  const ja = jaccard(words(a.fait), words(b.fait));
  if (ja >= 0.7) return true;
  if (Math.abs(a.sec - b.sec) <= 60 && ja >= 0.3) {
    // Même nombre dit à la voix puis lu à l'écran : mêmes chiffres, au même moment.
    const nb = new Set(factNumbers(b));
    const shared = factNumbers(a).filter((n) => nb.has(n));
    if (shared.length >= 2 || shared.some((n) => n.length >= 3)) return true;
  }
  return false;
}

/** Retire les doublons (même idée, ou mêmes chiffres au même moment) : on garde le plus important, valeurs réunies. */
export function dedupeFacts(facts: Fact[]): Fact[] {
  const sorted = [...facts].sort((a, b) => a.sec - b.sec);
  const kept: Fact[] = [];
  for (const f of sorted) {
    const i = kept.findIndex((k) => sameFact(k, f));
    if (i < 0) {
      kept.push({ ...f, valeurs: [...f.valeurs] });
      continue;
    }
    const k = kept[i];
    const better = f.importance > k.importance || (f.importance === k.importance && f.fait.length > k.fait.length);
    const merged = [...new Set([...k.valeurs, ...f.valeurs])].slice(0, 8);
    kept[i] = better ? { ...f, valeurs: merged } : { ...k, valeurs: merged };
  }
  return kept;
}

/** Un fait dont la phrase compare deux nombres (« supérieur à la moyenne de… ») perd sa comparaison : seules les valeurs restent. */
export const cleanFact = (f: Fact): Fact => {
  const fait = cleanFactText(f.fait);
  const importance = boostedImportance({ ...f, fait });
  return fait === f.fait && importance === f.importance ? f : { ...f, fait, importance };
};

/** Une condition chiffrée (« au moins cinq minutes », « seulement si… », « minimum », « seuil ») vaut au moins 4 : elle change ce qu'on fait ou ce qu'on conclut. */
const CONDITION_RE = /(?<![\p{L}])(?:au moins|au plus|minimum|maximum|seuil|uniquement|seulement|à partir de|ne compte)(?![\p{L}])/iu;
const NUMBER_WORD_RE = /(?<![\p{L}])(?:un|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|quinze|vingt|trente|cinquante|cent|mille)(?![\p{L}])|\d/iu;

export function boostedImportance(f: Pick<Fact, 'fait' | 'importance' | 'type'>): number {
  if (f.importance >= 4 || f.type === 'anecdote') return f.importance;
  return CONDITION_RE.test(f.fait) && NUMBER_WORD_RE.test(f.fait) ? 4 : f.importance;
}

/** Importance minimale d'un fait : le seuil par type (réglage, avertissement) ou, à défaut, `MIN_IMPORTANCE`. */
export const minImportanceOf = (type: FactType): number => MIN_IMPORTANCE_BY_TYPE[type] ?? MIN_IMPORTANCE;

/**
 * Faits retenus, comparaisons du modèle retirées, sans doublon, dans l'ordre de la vidéo.
 * Sans `min` : seuil par type (3 en général, 2 pour un réglage ou un avertissement) ; avec `min` : ce seuil pour tous.
 */
export function selectFacts(facts: Fact[], min?: number): Fact[] {
  return dedupeFacts(facts.filter((f) => f.importance >= (min ?? minImportanceOf(f.type))).map(cleanFact)).sort((a, b) => a.sec - b.sec);
}

/** Deux faits de deux extractions du même morceau disent-ils la même chose ? (plus large que `sameFact` : reformulation comprise) */
function sameIdea(a: Fact, b: Fact): boolean {
  if (sameFact(a, b)) return true;
  const wa = words(a.fait);
  const wb = words(b.fait);
  if (jaccard(wa, wb) >= 0.5) return true;
  if (Math.abs(a.sec - b.sec) > 90) return false;
  // Un fait presque contenu dans l'autre (même idée, moins de mots), ou les mêmes nombres significatifs et des mots en commun.
  const small = wa.size <= wb.size ? wa : wb;
  const big = wa.size <= wb.size ? wb : wa;
  let inside = 0;
  for (const w of small) if (big.has(w)) inside++;
  if (small.size >= 4 && inside / small.size >= 0.75) return true;
  const nb = new Set(factNumbers(b).filter((n) => n.length >= 3));
  return factNumbers(a).some((n) => n.length >= 3 && nb.has(n)) && jaccard(wa, wb) >= 0.2;
}

/** Union de deux extractions du même morceau : tous les faits de `a`, plus ceux de `b` qui n'y figurent pas déjà (même idée = écartée). */
export function unionFacts(a: Fact[], b: Fact[]): { facts: Fact[]; added: number } {
  const out = [...a];
  let added = 0;
  for (const f of b) {
    if (out.some((k) => sameIdea(k, f))) continue;
    out.push(f);
    added++;
  }
  return { facts: added ? out.map((f, i) => ({ f, i })).sort((x, y) => x.f.sec - y.f.sec || x.i - y.i).map((x) => x.f) : out, added };
}

/** Retire des faits (texte et valeurs) toute monnaie réelle ($, €, dollars) que la source (voix, écrans) n'écrit jamais avec ce nombre. */
export function sanitizeFacts(facts: Fact[], corpus: string): Fact[] {
  return facts.map((f) => {
    const fait = stripInventedCurrency(f.fait, corpus).text;
    const valeurs = f.valeurs.map((v) => stripInventedCurrency(v, corpus).text);
    return fait === f.fait && valeurs.every((v, i) => v === f.valeurs[i]) ? f : { ...f, fait, valeurs };
  });
}

// ---------- Découpage en morceaux ----------

export interface FactChunk {
  start: number;
  end: number;
  title?: string;
  paragraphs: Paragraph[];
  /** Dernier paragraphe du morceau précédent (contexte seulement : rien à en extraire). */
  lead?: { t: number; text: string };
}

export interface Chapter {
  start: number;
  title: string;
}

const paraLine = (p: Paragraph): string => `[${formatTime(p.start)}] ${p.text}`;
export const chunkText = (c: Pick<FactChunk, 'paragraphs'>): string => c.paragraphs.map(paraLine).join('\n');

/** Coupe une suite de paragraphes en morceaux de 3 à 5 min (et de CHUNK_MAX_CHARS caractères au plus). */
function splitByDuration(paras: Paragraph[], title?: string): FactChunk[] {
  if (!paras.length) return [];
  const first = paras[0].start;
  const total = Math.max(1, paras[paras.length - 1].end - first);
  const chars = paras.reduce((n, p) => n + p.text.length + 10, 0);
  let n = Math.ceil(total / CHUNK_MAX_SECONDS);
  if (n > 1 && total / n < CHUNK_MIN_SECONDS) n -= 1;
  n = Math.max(1, n, Math.ceil(chars / CHUNK_MAX_CHARS));
  n = Math.min(n, paras.length);
  const cuts: number[] = [0];
  for (let k = 1; k < n; k++) {
    const target = first + (total * k) / n;
    let best = -1;
    for (let i = cuts[cuts.length - 1] + 1; i < paras.length; i++) {
      if (best < 0 || Math.abs(paras[i].start - target) < Math.abs(paras[best].start - target)) best = i;
      if (paras[i].start > target) break;
    }
    if (best > cuts[cuts.length - 1]) cuts.push(best);
  }
  cuts.push(paras.length);
  const out: FactChunk[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const part = paras.slice(cuts[i], cuts[i + 1]);
    if (!part.length) continue;
    out.push({ start: part[0].start, end: part[part.length - 1].end, ...(title ? { title: cuts.length > 2 ? `${title} (${i + 1}/${cuts.length - 1})` : title } : {}), paragraphs: part });
  }
  return out;
}

/**
 * Morceaux de la passe 1 : un par chapitre YouTube (les chapitres de moins d'une minute sont rattachés au suivant,
 * ceux de plus de 5 min sont coupés) ; sans chapitres, des morceaux de 3 à 5 min coupés entre deux paragraphes.
 */
export function chunkForFacts(paragraphs: Paragraph[], chapters: Chapter[] = [], duration = 0): FactChunk[] {
  if (!paragraphs.length) return [];
  const end = Math.max(duration, paragraphs[paragraphs.length - 1].end) + 1;
  const ch = chapters
    .filter((c) => Number.isFinite(c.start) && c.start >= 0 && c.start < end)
    .sort((a, b) => a.start - b.start)
    .filter((c, i, all) => i === 0 || c.start > all[i - 1].start);
  let segs: { start: number; end: number; title?: string }[] = [];
  if (ch.length >= 2) {
    if (ch[0].start > 5) segs.push({ start: 0, end: ch[0].start });
    ch.forEach((c, i) => segs.push({ start: i === 0 && ch[0].start <= 5 ? 0 : c.start, end: i + 1 < ch.length ? ch[i + 1].start : end, title: c.title || undefined }));
    // Chapitres trop courts : rattachés au suivant (le dernier, au précédent).
    for (let i = 0; i < segs.length && segs.length > 1; ) {
      if (segs[i].end - segs[i].start >= CHAPTER_MIN_SECONDS) {
        i++;
        continue;
      }
      const j = i + 1 < segs.length ? i + 1 : i - 1;
      const a = Math.min(i, j);
      const b = Math.max(i, j);
      const title = [segs[a].title, segs[b].title].filter(Boolean).join(' + ') || undefined;
      segs.splice(a, 2, { start: segs[a].start, end: segs[b].end, ...(title ? { title } : {}) });
      i = Math.max(0, a - 1);
    }
  } else segs = [{ start: 0, end }];

  const chunks: FactChunk[] = [];
  for (const s of segs) {
    const part = paragraphs.filter((p) => p.start >= s.start && p.start < s.end);
    chunks.push(...splitByDuration(part, s.title));
  }
  for (let i = 1; i < chunks.length; i++) {
    const last = chunks[i - 1].paragraphs[chunks[i - 1].paragraphs.length - 1];
    if (last) chunks[i].lead = { t: last.start, text: last.text.slice(-300) };
  }
  return chunks;
}

// ---------- Consignes et prompts ----------

/** Consignes communes aux deux passes : des informations EXPLOITABLES, pas un résumé. */
export const SYSTEM_RULES = [
  'Tu produis des informations EXPLOITABLES, pas un résumé.',
  'Garde chaque chiffre, montant, pourcentage, durée et réglage tel quel (même valeur, même unité), avec son horodatage [m:ss].',
  'Pour chaque conseil : quoi faire, comment, avec quelles valeurs.',
  "Ignore les introductions, les remerciements, les appels à s'abonner et les anecdotes sans leçon.",
  'Ne rien inventer : écris « non précisé » quand un chiffre est flou ou absent.',
  'Ne calcule jamais toi-même une conversion ou un total : recopie ceux que la vidéo donne ; sinon « non précisé ».',
  'Ne compare jamais deux nombres (« supérieur à », « inférieur à », « au-dessus de la moyenne ») : donne chaque valeur seule avec son repère tel qu’il est écrit ; le programme fait les comparaisons.',
  'N’ajoute jamais une unité ou un symbole ($, €, %, min) qui n’est pas écrit ou dit dans la source : un nombre sans unité reste sans unité ; une monnaie de jeu (Robux, pièces) n’est pas une monnaie réelle.',
  'Phrases génériques interdites (« persévérer », « tester », « faire de la pub »…) : chaque phrase doit contenir un élément propre à CETTE vidéo (un chiffre, un nom, un réglage, un exemple de la vidéo).',
  'Tout est rédigé en français ; les noms propres, les noms de jeux et les termes de l’interface restent tels quels.',
].join('\n- ');

export const EXTRACT_SYSTEM = `Tu es un extracteur de faits. Règles :\n- ${SYSTEM_RULES}`;
export const SYNTH_SYSTEM = `Tu es un analyste qui prépare des fiches de travail à partir de faits extraits d’une vidéo. Règles :\n- ${SYSTEM_RULES}`;

export interface ScreenText {
  time: number;
  text: string;
}

/** Prompt de la passe 1 pour un morceau : le texte horodaté, plus le texte relevé à l'écran dans ce morceau. */
export function extractPrompt(meta: Pick<VideoMeta, 'title' | 'channel' | 'duration'>, chunk: FactChunk, screens: ScreenText[], known?: Fact[]): string {
  const lines: string[] = [
    `Vidéo : « ${meta.title} »${meta.channel ? ` (${meta.channel})` : ''}, durée ${formatTime(meta.duration)}.`,
    `Passage à analyser : de ${formatTime(chunk.start)} à ${formatTime(chunk.end)}${chunk.title ? ` — chapitre « ${chunk.title} »` : ''}.`,
    '',
    known
      ? 'Un premier relevé de ce passage existe déjà (liste « DÉJÀ RELEVÉ » plus bas, avant le texte). Relis le texte PHRASE PAR PHRASE : pour chaque phrase qui contient un nombre, une durée, un nom propre, ou une expression de cause, de condition ou de rythme (« parce que », « grâce à », « à cause de », « seulement si », « pendant », « chaque », « de plus en plus »), vérifie qu’un fait de la liste la couvre vraiment (la cause ou le nom propre compris) ; sinon ajoute-la. Ajoute UNIQUEMENT les faits exploitables qui n’y figurent pas encore : ne répète rien de la liste, même reformulé. Cherche surtout ce qu’un premier passage oublie parce que c’est dit en passant, au milieu d’une phrase : les CONDITIONS, les FRÉQUENCES, les MULTIPLICATEURS, les NOMS propres, les SOURCES de trafic ou de revenus, les règles et seuils, les conseils, les avertissements. Format JSON : {"faits":[{"t":"m:ss","type":"chiffre|reglage|methode|conseil|avertissement|anecdote","fait":"...","valeurs":["..."],"importance":1-5,"etape":"concept|developpement|lancement|pub|mises_a_jour|revenus|autre"}]}.'
      : 'Extrais UNIQUEMENT des faits exploitables de ce passage, au format JSON : {"faits":[{"t":"m:ss","type":"chiffre|reglage|methode|conseil|avertissement|anecdote","fait":"...","valeurs":["..."],"importance":1-5,"etape":"concept|developpement|lancement|pub|mises_a_jour|revenus|autre"}]}.',
    '- "t" : l’horodatage [m:ss] de la ligne où le fait est dit (repris du texte ci-dessous, jamais inventé).',
    '- "fait" : une phrase autonome en français, compréhensible sans le reste de la vidéo : QUOI (l’indicateur ou l’action), la CONDITION ou la CAUSE quand la vidéo la donne (« parce que », « au moment de », « seulement si »), et la valeur exacte. Les éléments d’une même liste ou d’une même définition vont dans UN SEUL fait (liste dans "valeurs"), pas un fait par élément.',
    '- "valeurs" : chaque chiffre, montant, pourcentage, durée ou réglage du fait, recopié TEL QUEL (ex. « 8 crédits par jour », « 2,68 % », « 0,008 »).',
    '- "etape" : concept (d’où vient l’idée, comment la valider) ; developpement (outils, durée et coût de production) ; lancement (bugs, rétention, indicateurs mesurés par la plateforme, événements de sortie) ; pub (réglages, coûts et résultats de la publicité) ; mises_a_jour (rythme, événements, mécanisme qui multiplie les joueurs) ; revenus (montants gagnés, coûts totaux, conversions) ; autre.',
    '- "type" : chiffre (donnée mesurée), reglage (valeur à saisir ou cocher), methode (suite d’étapes), conseil (action recommandée), avertissement (piège, erreur à éviter, publicité ou sponsor, affirmation non prouvée), anecdote.',
    '- "importance" : 5 = directement réutilisable (méthode, réglage à saisir, règle de la plateforme, seuil, coût, revenu, repère de comparaison, événement qui a déclenché un résultat chiffré) ; 4 = très utile ; 3 = utile ; 2 = détail d’outil ou chiffre accessoire qui ne sert pas à refaire la même chose (nombre de faces d’un modèle 3D, solde d’un compte affiché, prix d’un export, nom d’un menu), contexte ; 1 = anecdote, remerciement, mise en scène.',
    '- Un chiffre n’a de valeur que relié à son sujet : « 8 mille visites » devient « pic de 8 mille visites le jour de la sortie du mode hiver, après une mention dans la presse », pas un fait vide.',
    '- Une règle de fonctionnement de la plateforme (ce qui compte ou ne compte pas, comment le jeu est promu ou non), un réglage de publicité (objectif, budget, durée, ciblage, taux de conversion), un mécanisme qui a multiplié les joueurs ou les revenus : toujours importance 5.',
    '- Signale en « avertissement » tout passage de sponsor ou de promotion (outil, code, lien) et toute affirmation causale non démontrée.',
    '- Les blocs « ÉCRAN » sont du texte recopié depuis l’image à cet instant (tableaux de statistiques, réglages) : UN fait par réglage ou montant affiché (nom + valeur exacte), avec l’horodatage de l’écran. Un « ? » est illisible : n’invente pas le chiffre. Un écran de réglages que la voix commente est de l’importance 5. Les TABLEAUX de statistiques (une ligne par indicateur : valeur, variation, repères de comparaison) sont recopiés tels quels par le programme dans la fiche : n’en fais PAS un fait par ligne ; extrais seulement ce que la voix en dit (définition d’un indicateur, règle de la plateforme, seuil, conséquence, conseil).',
    '- Ignore le texte de l’interface INTERNE d’un jeu (boutiques, inventaire, scores, boutons) et les écrans sans rapport avec ce que dit la voix : ce n’est pas une donnée de la vidéo.',
    '- Une promesse ou un chiffre énoncé en introduction (titre, « je suis devenu… ») sans être démontré est un « avertissement », importance 3 au plus ; le chiffre démontré plus loin (écran, calcul, total) est le fait important.',
    '- Une RÈGLE ou un CONSEIL prononcé (« il faut… », « ne fais pas… avant de… », « la règle est que… », « ça ne compte que si… », « n’investis pas tant que… ») est TOUJOURS un fait à part, de type conseil ou avertissement, importance 5, avec sa condition et son seuil exacts dans "valeurs" (durée minimale, nombre, délai). Même chose pour la DÉFINITION d’un indicateur qui contient un seuil (« le pourcentage de joueurs qui … pendant au moins N minutes ») : fait à part, seuil exact dans "valeurs". Ne le fonds pas dans un fait voisin.',
    '- Un fait par sujet nommé : chaque événement ou levier qui a fait varier l’audience ou les revenus (avec le chiffre qu’il a produit), chaque source de trafic citée (créateurs de contenu, partenaires, réseaux), le rythme de publication ou de mise à jour, les jours ou périodes à forte audience, chaque programme de revenus ou de récompenses de la plateforme avec son NOM exact et son montant, chaque coût ou investissement chiffré.',
    '- Le nom exact d’un programme, d’un outil, d’un événement ou d’un indicateur est écrit tel que dit ou lu (« Nom du programme »), jamais remplacé par une description vague. Même règle pour une fréquence, un seuil, un multiplicateur et une CAUSE donnée par la voix : on ne les remplace pas par un mot vague (« régulier » pour « chaque semaine », « beaucoup » pour « trois fois plus », « après la mise à jour » pour « à cause de l’événement X »), on les recopie avec leur nom ou leur valeur exacts.',
    '- Ne compare jamais deux chiffres dans "fait" : donne la valeur et son repère (« médiane 20,4 min ») sans dire « supérieur » ou « inférieur ». N’ajoute jamais $, € ni une autre unité qui n’est pas dans le texte ou sur l’écran.',
    '- Cherche activement ces cinq familles : elles sont souvent dites en passant, au milieu d’une phrase, et c’est ce qu’on oublie le plus. Chacune est un fait à part, importance 4 ou 5 : (1) les CONDITIONS (« ne compte que si… », « seulement après N minutes », « à condition que… », « tant que… ») avec leur seuil ; (2) les FRÉQUENCES et rythmes (« chaque mois », « tous les deux jours », « le dimanche soir », « une fois par trimestre ») ; (3) les MULTIPLICATEURS et variations (« ×2 », « quintuplé », « 10 fois plus », « divisé par deux ») avec ce qui les a causés quand la voix le dit ; (4) les NOMS propres d’événements, de programmes, de tactiques, d’outils, de personnes ou de chaînes cités (écrits tels que dits) ; (5) les SOURCES de trafic ou de revenus (médias, créateurs de contenu, algorithme, partenaires) et leur effet.',
    known ? '- Pas plus de 12 faits ; {"faits":[]} si tout est déjà dans la liste. Réponds uniquement avec le JSON.' : '- Pas plus de 24 faits ; aucun fait si le passage n’en contient pas : {"faits":[]}. Réponds uniquement avec le JSON.',
  ];
  if (known?.length) lines.push('', 'DÉJÀ RELEVÉ (ne pas répéter) :', ...known.map((f) => `- [${f.t}] ${f.fait}${f.valeurs.length ? ` — ${f.valeurs.join(' ; ')}` : ''}`));
  else if (known) lines.push('', 'DÉJÀ RELEVÉ : rien.');
  if (chunk.lead) lines.push('', `(Fin du passage précédent, pour le contexte seulement — n’en extrais rien : [${formatTime(chunk.lead.t)}] ${chunk.lead.text})`);
  lines.push('', 'Texte horodaté :', chunkText(chunk));
  for (const s of screens) lines.push('', `ÉCRAN [${formatTime(s.time)}] (texte lu sur l’image) :`, s.text);
  return lines.join('\n');
}

/** Ligne d'un fait dans le prompt de la passe 2. */
export function factLine(f: Fact): string {
  const v = f.valeurs.filter((x) => !f.fait.includes(x));
  return `[${f.t}] (${f.type}, ${f.importance}) ${f.fait}${v.length ? ` — valeurs : ${v.join(' ; ')}` : ''}`;
}

/** Faits à envoyer à la passe 2 : tous si ça tient dans `maxChars`, sinon les plus importants d'abord (ordre vidéo conservé). */
export function fitFacts(facts: Fact[], maxChars: number): { facts: Fact[]; dropped: number } {
  let size = facts.reduce((n, f) => n + factLine(f).length + 1, 0);
  if (size <= maxChars) return { facts, dropped: 0 };
  const drop = new Set<Fact>();
  for (const f of [...facts].sort((a, b) => a.importance - b.importance || b.sec - a.sec)) {
    if (size <= maxChars) break;
    size -= factLine(f).length + 1;
    drop.add(f);
  }
  return { facts: facts.filter((f) => !drop.has(f)), dropped: drop.size };
}

export const STAGES = ['Concept', 'Développement', 'Lancement', 'Pub', 'Mises à jour', 'Revenus'];

/** Lignes des faits pour la passe 2 : rangés sous un titre par étape (ordre des étapes, puis ordre de la vidéo) si le modèle les a classés. */
export function factsByStage(facts: Fact[]): string[] {
  if (!facts.some((f) => f.etape)) return facts.map(factLine);
  const out: string[] = [];
  for (const id of STAGE_IDS) {
    const part = facts.filter((f) => (f.etape ?? 'autre') === id);
    if (!part.length) continue;
    out.push(`ÉTAPE ${STAGE_TITLES[id]} :`, ...part.map(factLine));
  }
  return out;
}

export interface SynthesisInput {
  meta: Pick<VideoMeta, 'title' | 'channel' | 'duration' | 'description'>;
  facts: Fact[];
  demande?: string;
  /** Vrai quand le programme écrit lui-même la puce « titre » de Prudence (le modèle ne doit pas la faire). */
  titleClaim?: boolean;
}

/** Part de la passe 2 : tout en un appel, ou deux appels (a = actions et prudence ; b = réponse et 5 lignes). */
export type SynthPart = 'all' | 'a' | 'b';

/** Prompt de la passe 2 : range les faits par étape et rédige les sections écrites par le modèle (les tableaux sont faits par le code). */
export function synthesisPrompt(i: SynthesisInput, part: SynthPart = 'all'): string {
  const desc = i.meta.description.replace(/\s+/g, ' ').trim().slice(0, 700);
  const withTop = part !== 'a';
  const withBody = part !== 'b';
  const lines = [
    `Vidéo : « ${i.meta.title} »${i.meta.channel ? ` (${i.meta.channel})` : ''}, durée ${formatTime(i.meta.duration)}.`,
    i.titleClaim ? 'Le titre mêle une monnaie réelle et une monnaie de jeu : le programme écrit lui-même la comparaison du titre avec les montants obtenus. N’écris AUCUNE puce sur le titre.' : '',
    desc ? `Description publiée avec la vidéo (cherche-y sponsors, liens d’affiliation, offres) : « ${desc} »` : '',
    i.demande ? `Demande de l’utilisateur : « ${i.demande} »` : '',
    '',
    `FAITS extraits de la vidéo (déjà filtrés et sans doublon ; [m:ss] = horodatage ; entre parenthèses : type et importance)${i.facts.some((f) => f.etape) ? ', rangés par étape' : ''} :`,
    ...factsByStage(i.facts),
    '',
    `Écris EXACTEMENT les sections Markdown suivantes, dans cet ordre, et rien d’autre (les chiffres clés, les tableaux lus à l’écran et les passages sources sont ajoutés automatiquement : ne les écris pas) :`,
    ...(withTop && i.demande
      ? ['## Réponse à ta demande', '(3 à 5 lignes AU PLUS, directes : la première ligne répond (oui, non, en partie) ; les suivantes donnent les 3 ou 4 chiffres exacts qui rendent la vidéo exploitable (réglages, seuils, coûts, repères mesurés à l’écran), chacun avec son [m:ss] ; ne reprends pas comme preuve la promesse du titre ou d’une introduction ; la dernière dit ce qui manque pour trancher, si quelque chose manque. Aucune phrase d’introduction.)', '']
      : []),
    ...(withTop ? ['## En 5 lignes', '(exactement 5 puces courtes, une idée distincte chacune, avec ses chiffres exacts et leur [m:ss])', ''] : []),
    ...(withBody
      ? [
          '## Actions par étape',
          `(sous-titres ### choisis parmi : ${STAGES.join(', ')} — dans cet ordre, en omettant l’étape sans action. Sous chaque étape, des cases à cocher « - [ ] Verbe à l’infinitif … — comment — valeur à saisir ou seuil à respecter [m:ss] ».`,
          '  • CHAQUE case commence par un verbe à l’infinitif (Lancer, Régler, Vérifier, Attendre, Éviter, Copier…) et vient d’UN fait de type methode, reglage, conseil ou avertissement, dont elle reprend le [m:ss] exact ;',
          '  • un constat n’est PAS une action : « le jeu a eu… », « la pub a coûté… », « le taux est de… » vont dans les chiffres clés, jamais ici. Un chiffre n’apparaît dans une case que comme valeur à saisir ou seuil à respecter ;',
          '  • une règle de la plateforme ou un conseil prononcé (« ne fais pas X avant Y », « ça ne compte que si… ») devient une case (« Attendre… », « Ne pas… avant… ») ;',
          '  • regroupe les faits d’un même sujet dans une seule case sans perdre une valeur ; ignore les détails d’outil. Étapes : Concept = d’où vient l’idée et comment la valider ; Développement = outils, durée, coût de production ; Lancement = bugs, rétention, événements, indicateurs que la plateforme mesure ; Pub = réglages et coûts de publicité ; Mises à jour = rythme, événements, mécanisme qui multiplie les joueurs ; Revenus = montants, coûts, conversions.)',
          '',
          '## Prudence',
          '(6 puces au plus, JAMAIS deux puces sur le même sujet ; chacune cite un élément précis de CETTE vidéo avec son [m:ss] quand il existe :',
          '  • sponsor, publicité, lien d’affiliation : UNE seule puce par sponsor (nom exact, où on le voit, avantage reçu si les faits le disent) ;',
          ...(i.titleClaim ? [] : ['  • titre exagéré : recopie la promesse du titre et les montants réellement donnés dans les faits, chacun avec son unité exacte ; une monnaie de jeu n’est pas une monnaie réelle ;']),
          '  • biais du survivant : un seul succès est montré comme reproductible ; dis ce que la vidéo ne dit pas (nombre d’essais ratés, chance, audience ou budget de départ, temps passé) ;',
          '  • affirmations non prouvées : cite chaque affirmation causale présentée comme une règle sans mesure ni source dans la vidéo, et dis ce qui manque pour la croire.)',
          '',
        ]
      : []),
    withBody ? 'Couverture : chaque fait d’importance 4 ou 5 doit se retrouver dans ta réponse (réponse, 5 lignes, case d’action ou puce de prudence) ou dans les chiffres clés ajoutés par le programme ; les faits de type reglage, methode, conseil et avertissement deviennent chacun une case d’action (condition, fréquence, multiplicateur ou nom propre compris). N’ajoute aucune cause (« grâce à… », « à cause de… ») que les faits ne relient pas.' : '',
    'Rappel : utilise uniquement les faits ci-dessus et la description ; reprends les valeurs exactement ; ne compare jamais deux nombres entre eux ; n’ajoute aucune unité absente des faits ; aucune phrase générique ; « non précisé » quand une valeur manque ; ne dis jamais d’une affirmation qu’elle est vérifiée si la vidéo n’en donne aucune preuve.',
  ];
  return lines.filter((l, k, a) => !(l === '' && a[k - 1] === '')).join('\n');
}

export interface NoteHit {
  title: string;
  path: string;
  heading?: string;
  excerpt: string;
  score: number;
}

/** Prompt qui demande 2 ou 3 requêtes (tirées des faits) pour chercher dans les notes de l'utilisateur. */
export function notesQueriesPrompt(facts: Fact[], demande?: string): string {
  return [
    'Voici des faits tirés d’une vidéo. Propose 3 requêtes courtes (4 à 10 mots chacune, en français) pour retrouver, dans les notes personnelles d’une personne, ce qui se rapproche de ces faits : ses projets, ses décisions, ses chiffres, ses méthodes.',
    'Les requêtes doivent reprendre des sujets précis des faits (réglages, méthodes, indicateurs, étapes), jamais des généralités.',
    demande ? `Demande de la personne : « ${demande} »` : '',
    '',
    ...facts.slice(0, 18).map(factLine),
    '',
    'Réponds uniquement avec un tableau JSON de 3 chaînes.',
  ]
    .filter((l, k, a) => !(l === '' && a[k - 1] === ''))
    .join('\n');
}

/** Réponse (JSON ou lignes) → au plus 3 requêtes propres. */
export function parseQueries(raw: string): string[] {
  const text = String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim();
  let list: unknown[] = [];
  try {
    const j: unknown = JSON.parse(text);
    list = Array.isArray(j) ? j : j && typeof j === 'object' ? (Object.values(j).find(Array.isArray) as unknown[]) ?? [] : [];
  } catch {
    list = (text.match(/"((?:[^"\\]|\\.)+)"/g) ?? []).map((s) => s.slice(1, -1));
    if (!list.length) list = text.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-*\d.)]+\s*)/, ''));
  }
  return [...new Set(list.map((q) => String(q ?? '').replace(/\s+/g, ' ').trim()).filter((q) => q.length >= 6))].slice(0, 3);
}

/** Requêtes de secours (sans modèle) : les faits les plus importants, de types différents. */
export function fallbackQueries(facts: Fact[], demande?: string): string[] {
  const out: string[] = [];
  if (demande) out.push(demande.slice(0, 120));
  const seen = new Set<FactType>();
  for (const f of [...facts].sort((a, b) => b.importance - a.importance || a.sec - b.sec)) {
    if (out.length >= 3) break;
    if (seen.has(f.type)) continue;
    seen.add(f.type);
    out.push(f.fait.slice(0, 120));
  }
  return out.slice(0, 3);
}

/** Notes trouvées (dédoublonnées par note, meilleur score d'abord) pour le prompt « Pour ton projet ». */
export function mergeNoteHits(groups: NoteHit[][], max = 8): NoteHit[] {
  const best = new Map<string, NoteHit>();
  for (const hit of groups.flat()) {
    const k = `${hit.path}#${hit.heading ?? ''}`;
    const cur = best.get(k);
    if (!cur || hit.score > cur.score) best.set(k, hit);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, max);
}

/** Prompt de la section « Pour ton projet » : 3 à 5 idées, chacune reliée à une note citée. */
export function projectPrompt(facts: Fact[], notes: NoteHit[], demande?: string): string {
  return [
    'Tu relies les faits d’une vidéo aux NOTES de l’utilisateur (son propre projet).',
    demande ? `Demande de l’utilisateur : « ${demande} »` : '',
    '',
    'FAITS de la vidéo :',
    ...facts.slice(0, 24).map(factLine),
    '',
    'NOTES de l’utilisateur (extraits retrouvés par le sens) :',
    ...notes.map((n, k) => `Note ${k + 1} — « ${n.title}${n.heading && n.heading !== n.title ? ` › ${n.heading}` : ''} » (${n.path}) :\n${n.excerpt.replace(/\s+/g, ' ').slice(0, 600)}`),
    '',
    'Écris 3 à 5 puces, chacune : « idée concrète tirée d’un fait de la vidéo (valeurs exactes, [m:ss]) — lien avec la note « titre » (chemin) : ce que ça change ou complète dans le projet ».',
    '- Cite toujours la note par son titre entre « » et son chemin entre parenthèses.',
    '- N’utilise que le contenu des notes ci-dessus : n’invente aucun détail du projet.',
    '- Si aucune note n’a de lien réel avec les faits, écris uniquement : « Aucune note de ta base ne se rapporte à ces faits. »',
    '- Réponds en français, avec les puces seulement (pas de titre).',
  ]
    .filter((l, k, a) => !(l === '' && a[k - 1] === ''))
    .join('\n');
}

// ---------- Texte à l'écran : quelles images garder ----------

const CUE_SHOW = /as you can see|you can see|as you see|look at (?:this|that|these|the)|let me show|i(?:'ll| will) show|here(?:'s| is| are| we| you)|this is (?:my|the|how|what|where)|these (?:are|stats|numbers)|on (?:the|my) screen|right here|over here|(?:exact|these|same) settings|copy (?:them|these|this)|comme (?:tu|vous) (?:peux|pouvez) (?:le )?voir|voici|regarde[zr]?|à l'écran|ici on/;
const CUE_TOPIC = /\bstats?\b|statistics|metrics?|analytics|dashboard|settings?|budget|ad credits?|retention|conversion|revenue|earnings?|calculator|click[- ]through|impressions?|concurrent|playtime|statistiques?|indicateurs?|réglages?|paramètres?|tableau|rétention|revenus?|crédits?/;
const NUM_UNIT = /\d[\d.,]*\s*(?:%|percent|k\b|m\b|million|thousand|robux|dollars?|euros?|usd|credits?|minutes?|min\b|days?|players?|ccu)|[$€]\s?\d|\d{3,}/gi;

/** Intérêt d'un paragraphe pour une image : mots qui montrent un écran, sujets de statistiques, chiffres dits. `at` = position (0 à 1). */
export function screenCueScore(text: string): { score: number; at: number } {
  const t = text.toLowerCase();
  const show = CUE_SHOW.exec(t);
  const topic = CUE_TOPIC.exec(t);
  const nums = t.match(NUM_UNIT) ?? [];
  const score = (show ? 2 : 0) + (topic ? 2 : 0) + Math.min(4, nums.length);
  const first = nums[0];
  const firstNum = first ? t.indexOf(first) : -1;
  const idx = show ? show.index : topic ? topic.index : firstNum;
  return { score, at: idx >= 0 && t.length ? Math.min(1, idx / t.length) : 0.2 };
}

// ---------- Fiche : sections et rendu ----------

export interface SynthesisParts {
  answer?: string;
  summary?: string;
  actions?: string;
  prudence?: string;
}

/** Texte du modèle → sections reconnues par leur titre (les titres inconnus sont ignorés). */
export function parseSynthesis(md: string): SynthesisParts {
  const out: SynthesisParts = {};
  for (const block of String(md ?? '').split(/^##\s+/m).slice(1)) {
    const nl = block.indexOf('\n');
    const head = plain(nl < 0 ? block : block.slice(0, nl)).replace(/[^a-z0-9 ]/g, ' ').trim();
    const body = (nl < 0 ? '' : block.slice(nl + 1)).trim().replace(/^(\s*)[-*]\s*[•·]\s*/gm, '$1- ').replace(/^(\s*)[•·]\s*/gm, '$1- ');
    if (!body) continue;
    if (head.startsWith('reponse')) out.answer ??= body;
    else if (head.startsWith('en 5') || head.includes('5 lignes')) out.summary ??= body;
    else if (head.startsWith('action')) out.actions ??= body;
    else if (head.startsWith('prudence')) out.prudence ??= body;
  }
  return out;
}

const cell = (s: string): string => s.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();

/** Ordre des types dans les chiffres clés, à importance égale : une donnée mesurée avant un réglage, un conseil, un avertissement. */
const FIGURE_TYPE_RANK: Record<FactType, number> = { chiffre: 0, reglage: 1, methode: 2, conseil: 3, avertissement: 4, anecdote: 5 };

/**
 * Faits chiffrés : les `max` plus importants (puis par type, puis dans l'ordre de la vidéo) vont dans `main` ; le reste dans `rest`.
 * Sont retirés : les détails d'interface (solde, nombre de faces…), les faits dont tous les chiffres sont déjà dans un tableau
 * recopié de l'écran (`tables`), et les doublons (même chiffre dit à deux horodatages : on garde le plus important).
 */
export function splitFigures(facts: Fact[], max = MAX_KEY_FIGURES, tables: ScreenTable[] = []): { main: Fact[]; rest: Fact[] } {
  const inTables = tableNumbers(tables);
  const candidates = facts
    .filter((f) => f.type !== 'anecdote' && f.valeurs.some((v) => /\d/.test(v)) && !isDetailFact(f))
    .filter((f) => {
      const nums = numberTokens(f.valeurs.join(' '));
      return !(nums.length && nums.every((n) => inTables.has(n)));
    })
    .sort((a, b) => b.importance - a.importance || FIGURE_TYPE_RANK[a.type] - FIGURE_TYPE_RANK[b.type] || a.sec - b.sec);
  const kept: Fact[] = [];
  for (const f of candidates) if (!kept.some((k) => sameFigure(k, f))) kept.push(f);
  // Pas plus de 3 lignes dans une même fenêtre de 20 s (un seul écran ne doit pas remplir tout le tableau) : le surplus passe dans « Tous les chiffres ».
  const main: Fact[] = [];
  const rest: Fact[] = [];
  for (const f of kept) {
    const crowded = main.filter((m) => Math.abs(m.sec - f.sec) <= 20).length >= 3;
    if (main.length < max && !crowded) main.push(f);
    else rest.push(f);
  }
  const byTime = (a: Fact, b: Fact): number => a.sec - b.sec;
  return { main: main.sort(byTime), rest: rest.sort(byTime) };
}

/** Faits chiffrés à mettre dans le tableau « Indicateurs et valeurs » (voir `splitFigures`). */
export const keyFigures = (facts: Fact[], max = MAX_KEY_FIGURES, tables: ScreenTable[] = []): Fact[] => splitFigures(facts, max, tables).main;

/** Tableau « indicateur | valeur | horodatage » (le marqueur [m:ss] devient un lien &t= au rendu de la fiche). */
export function renderKeyFigures(rows: Fact[]): string {
  if (!rows.length) return 'Aucun chiffre relevé dans cette vidéo.';
  return ['| Indicateur | Valeur | Horodatage |', '|---|---|---|', ...rows.map((f) => `| ${cell(f.fait)} | ${cell(f.valeurs.join(' ; '))} | [${f.t}] |`)].join('\n');
}

/** Passages sources : les faits les mieux notés avec leur horodatage (jamais la première ligne d'une tranche). */
export function sourcePassages(facts: Fact[], max = 12): string {
  const top = [...facts].sort((a, b) => b.importance - a.importance || a.sec - b.sec).slice(0, max).sort((a, b) => a.sec - b.sec);
  if (!top.length) return 'Aucun passage retenu.';
  return top
    .map((f) => {
      const extra = f.valeurs.filter((v) => !f.fait.includes(v));
      return `- [${f.t}] ${f.fait}${extra.length ? ` (${extra.join(' ; ')})` : ''} — importance ${f.importance}/5`;
    })
    .join('\n');
}

export interface FicheSections extends SynthesisParts {
  facts: Fact[];
  /** Section « Pour ton projet » : seulement si les notes de l'utilisateur étaient disponibles. */
  project?: string;
  /** Tableaux de statistiques lus sur les écrans (recopiés tels quels, avec leurs colonnes d'origine). */
  tables?: ScreenTable[];
}

/** Les 6 sections imposées (plus « Réponse à ta demande » en tête s'il y a une demande) ; « Pour ton projet » seulement si fournie. */
export function assembleFiche(s: FicheSections): string {
  const tables = s.tables ?? [];
  const { main, rest } = splitFigures(s.facts, MAX_KEY_FIGURES, tables);
  const blocks: string[] = [];
  if (s.answer) blocks.push(`## Réponse à ta demande\n\n${s.answer.trim()}`);
  blocks.push(`## En 5 lignes\n\n${(s.summary ?? '(non produit par le modèle)').trim()}`);
  blocks.push(`## Actions par étape\n\n${(s.actions ?? '(non produit par le modèle)').trim()}`);
  const figs: string[] = [];
  if (tables.length) figs.push('### Tableaux lus à l’écran', ...tables.map(renderScreenTable));
  figs.push(...(tables.length ? ['### Indicateurs et valeurs'] : []), renderKeyFigures(main));
  blocks.push(`## Chiffres clés\n\n${figs.join('\n\n')}`);
  blocks.push(`## Prudence\n\n${(s.prudence ?? '(non produit par le modèle)').trim()}`);
  // Rien d'important ne se perd : un fait d'importance ≥ 4 dont ni les chiffres ni les mots ne sont dans la fiche est ajouté par le code.
  const others = otherPoints(s.facts, [...blocks, rest.length ? renderKeyFigures(rest) : ''].join('\n\n'));
  if (others) blocks.push(`## Autres points repérés dans la vidéo\n\n${others}`);
  if (s.project) blocks.push(`## Pour ton projet\n\n${s.project.trim()}`);
  blocks.push(`## Passages sources\n\n${sourcePassages(s.facts)}`);
  if (rest.length) blocks.push(`<details>\n<summary>Tous les chiffres (${rest.length} de plus)</summary>\n\n${renderKeyFigures(rest)}\n\n</details>`);
  return blocks.join('\n\n');
}

/** Nombre maximal de lignes de « Autres points repérés dans la vidéo ». */
export const MAX_OTHER_POINTS = 24;

/** Rang d'un fait pour « Autres points » : l'importance d'abord, puis les faits qui portent une valeur ou un conseil / réglage / avertissement / méthode avant une simple phrase. */
const otherRank = (f: Fact): number => f.importance * 10 + (f.valeurs.length ? 1 : 0) + (f.type === 'conseil' || f.type === 'avertissement' || f.type === 'methode' ? 1 : 0);

/** Pas plus de 2 lignes dans une même fenêtre de 20 s (un seul écran ne doit pas remplir la section). */
const OTHER_PER_WINDOW = 2;

/** Faits importants absents du reste de la fiche (voir `uncoveredFacts`), sans doublon, du plus important au moins important, rangés dans l'ordre de la vidéo. */
export function otherPoints(facts: Fact[], mdSoFar: string, max = MAX_OTHER_POINTS): string {
  // Importance ≥ 4 d'abord ; les faits d'importance 3 ne comblent que les places restantes (le classement les met après).
  const missing = uncoveredFacts(facts, mdSoFar, 3)
    .sort((a, b) => otherRank(b) - otherRank(a) || FIGURE_TYPE_RANK[a.type] - FIGURE_TYPE_RANK[b.type] || a.sec - b.sec);
  // Les doublons sont écartés, puis on garde les mieux classés (jamais les premiers de la vidéo), avant de les remettre dans l'ordre du temps.
  const unique = unionFacts([], missing).facts;
  const rank = new Map(missing.map((f, i) => [f, i] as const));
  const byRank = [...unique].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  const picked: Fact[] = [];
  for (const f of byRank) {
    if (picked.length >= max) break;
    if (picked.filter((p) => Math.abs(p.sec - f.sec) <= 20).length >= OTHER_PER_WINDOW) continue;
    picked.push(f);
  }
  picked.sort((a, b) => a.sec - b.sec);
  return picked
    .map((f) => {
      const extra = f.valeurs.filter((v) => !f.fait.includes(v));
      return `- [${f.t}] ${f.fait}${extra.length ? ` (${extra.join(' ; ')})` : ''}`;
    })
    .join('\n');
}

/** Contexte des garde-fous appliqués au texte du modèle (voir `finalizeParts`). */
export interface FinalizeContext {
  title: string;
  facts: Fact[];
  /** Texte de la vidéo et des écrans : seule source des unités monétaires permises. */
  corpus: string;
  /** Voix et écrans situés dans le temps : sert à recaler un horodatage décalé (absent : pas de recalage). */
  sources?: TimedSource[];
}

/**
 * Garde-fous du code sur les sections écrites par le modèle : comparaisons de nombres retirées (seules celles que le code
 * confirme sont gardées), monnaie réelle inventée retirée, actions limitées aux actions à l'infinitif tirées d'un fait de
 * méthode / réglage / conseil / avertissement, puces de Prudence sans doublon, puce « titre » calculée par le code.
 */
export function finalizeParts(parts: SynthesisParts, ctx: FinalizeContext): { parts: SynthesisParts; notes: string[] } {
  const notes: string[] = [];
  const clean = (text: string | undefined, label: string): string | undefined => {
    if (!text) return text;
    const cmp = sanitizeComparisons(text);
    if (cmp.removed.length) notes.push(`${label} : ${cmp.removed.length} comparaison(s) de nombres retirée(s) (non vérifiable ou fausse).`);
    const cur = stripInventedCurrency(cmp.text, ctx.corpus);
    if (cur.removed.length) notes.push(`${label} : unité monétaire absente de la source retirée (${cur.removed.slice(0, 3).join(', ')}).`);
    const cause = stripUnsupportedCause(cur.text, ctx.facts);
    if (cause.removed.length) notes.push(`${label} : ${cause.removed.length} lien(s) de cause sans fait à l’appui retiré(s) (${cause.removed.slice(0, 2).join(' | ')}).`);
    if (!ctx.sources?.length) return cause.text;
    const ts = fixTimestamps(cause.text, ctx.sources);
    if (ts.fixed.length) notes.push(`${label} : horodatage recalé sur l’endroit où le chiffre est dit (${ts.fixed.slice(0, 3).join(', ')}).`);
    return ts.text;
  };
  const out: SynthesisParts = {};
  if (parts.answer) out.answer = clean(parts.answer, 'Réponse');
  if (parts.summary) out.summary = clean(parts.summary, 'En 5 lignes');
  if (parts.actions) {
    const f = filterActions(clean(parts.actions, 'Actions') ?? '', ctx.facts);
    if (f.dropped.length) notes.push(`Actions : ${f.dropped.length} ligne(s) retirée(s) (pas à l’infinitif ou sans fait d’action à l’appui).`);
    out.actions = f.kept ? f.text : fallbackParts(ctx.facts).actions;
  }
  if (parts.prudence) {
    const claim = titleClaimLine(ctx.title, ctx.facts);
    const dd = dedupeBullets(clean(parts.prudence, 'Prudence') ?? '', claim ? ['titre'] : []);
    if (dd.dropped.length) notes.push(`Prudence : ${dd.dropped.length} puce(s) en double retirée(s).`);
    out.prudence = [claim, dd.text].filter(Boolean).join('\n');
  } else {
    const claim = titleClaimLine(ctx.title, ctx.facts);
    if (claim) out.prudence = claim;
  }
  return { parts: out, notes };
}

/** Tableaux d'écran (colonnes d'origine) des descriptions d'images, prêts pour `assembleFiche`. */
export const screenTablesOf = (screens: ScreenText[], max = 4): ScreenTable[] => parseScreenTables(screens, max);

/** Résumé court pour Claude : les 5 lignes (ou la réponse) et les chiffres clés principaux. */
export function toolSummary(s: FicheSections, maxFigures = 8): string {
  const head = (s.answer ? `${s.answer.trim()}\n\n` : '') + (s.summary ?? '').trim();
  const top = keyFigures(s.facts, maxFigures);
  const figs = top.map((f) => `- ${f.fait} : ${f.valeurs.join(' ; ')} [${f.t}]`).join('\n');
  return [head, figs ? `Chiffres clés :\n${figs}` : ''].filter(Boolean).join('\n\n').trim();
}

/**
 * Nombres de la fiche (3 chiffres ou plus) qui n'existent dans aucune source (texte de la vidéo, écrans, faits, titre).
 * Un chiffre calculé par le modèle apparaît ici : c'est un avertissement « à vérifier », pas une erreur.
 */
export function ungroundedNumbers(md: string, sources: string[]): string[] {
  const known = numberKeys(sources.join('\n'));
  const text = md.replace(/\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–]\s*\d{1,2}:\d{2}(?::\d{2})?)?\]/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  const out = new Set<string>();
  for (const m of text.match(/\d[\d.,]*\d/g) ?? []) {
    const key = m.replace(/[.,]/g, '');
    if (key.length < 3) continue;
    if (known.some((k) => k === key || (k.length > key.length && k.startsWith(key)))) continue;
    out.add(m);
  }
  return [...out];
}

/** Texte de la section « Pour ton projet » quand rien dans les notes ne se rapporte aux faits (jamais d'idée inventée). */
export const NO_PROJECT_LINK = 'Aucune note de ta base ne se rapporte à ces faits.';

/** Garde-fou : la section projet doit citer au moins une des notes réellement retrouvées, sinon elle est remplacée. */
export function groundProject(text: string, hits: Pick<NoteHit, 'title'>[]): string {
  const t = plain(text);
  if (!t.trim() || t.includes(plain('Aucune note de ta base'))) return NO_PROJECT_LINK;
  return hits.some((h) => h.title && t.includes(plain(h.title))) ? text.trim() : NO_PROJECT_LINK;
}

/** Sections de secours (sans modèle) construites uniquement à partir des faits : jamais de texte inventé. */
export function fallbackParts(facts: Fact[]): Required<Omit<SynthesisParts, 'answer'>> {
  const vals = (f: Fact) => {
    const extra = f.valeurs.filter((v) => !f.fait.includes(v));
    return extra.length ? ` (${extra.join(' ; ')})` : '';
  };
  const top = [...facts].sort((a, b) => b.importance - a.importance || a.sec - b.sec).slice(0, 5).sort((a, b) => a.sec - b.sec);
  const todo = facts.filter((f) => (f.type === 'reglage' || f.type === 'methode' || f.type === 'conseil') && !isDetailFact(f));
  const warn = facts.filter((f) => f.type === 'avertissement');
  return {
    summary: top.length ? top.map((f) => `- ${f.fait}${vals(f)} [${f.t}]`).join('\n') : 'Aucun fait exploitable relevé.',
    actions: todo.length ? todo.map((f) => `- [ ] ${f.fait}${vals(f)} [${f.t}]`).join('\n') : 'Aucune action précise relevée.',
    prudence: warn.length ? warn.map((f) => `- ${f.fait}${vals(f)} [${f.t}]`).join('\n') : '- Aucun avertissement relevé dans les faits extraits : vérifie toi-même les affirmations non prouvées.',
  };
}
