// Module Vidéo : garde-fous écrits en CODE (sans Electron ni réseau, tout est testé hors ligne par selftest-video.ts).
//
// Le modèle de langage rédige mal les comparaisons, les unités et les listes : il écrit « 29,6 min, inférieur à la moyenne
// de 20,4 min », met un « $ » devant un nombre en Robux, range un constat dans les actions, répète deux fois le même
// sponsor. Ce fichier retire ou recalcule tout ce qu'un programme sait faire mieux que lui :
//  - tableaux de statistiques lus sur les images : recopiés tels quels, lecture « au-dessus / en dessous » calculée ;
//  - comparaisons de la rédaction : vérifiées sur les nombres, sinon retirées ;
//  - unités monétaires jamais inventées ;
//  - actions : uniquement à l'infinitif et reliées à un fait de type méthode, réglage, conseil ou avertissement ;
//  - puces de prudence sans doublon ; ligne « titre » calculée.
import { formatTime } from './video-time';
import type { Fact } from './video-facts';

const plain = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

/** Nombre d'un texte : « 29.6 min » → 29.6 ; « 13,483,776 » → 13483776 ; « 2,5 » → 2.5 (null si aucun nombre). */
export function parseNumber(s: string): number | null {
  const m = /-?\d[\d.,   ]*\d|-?\d/.exec(String(s ?? ''));
  if (!m) return null;
  let t = m[0].replace(/[   ]/g, '');
  const dot = t.lastIndexOf('.');
  const comma = t.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) {
    const dec = Math.max(dot, comma) === dot ? '.' : ',';
    t = dec === '.' ? t.replace(/,/g, '') : t.replace(/\./g, '').replace(',', '.');
  } else if (comma >= 0) t = /^-?\d{1,3}(?:,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
  else if (dot >= 0 && /^-?\d{1,3}(?:\.\d{3}){2,}$/.test(t)) t = t.replace(/\./g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Nombres d'un texte, sans séparateurs et sans les rangs (« 90e », « 80th »), pour comparer deux textes. */
export function numberTokens(s: string): string[] {
  const t = String(s ?? '')
    .replace(/(\d)[   ](?=\d{3}(?!\d))/g, '$1')
    .replace(/\d+(?:e|è|ème|er|th|st|nd|rd)(?![\p{L}\d])/giu, ' ');
  return [...new Set((t.match(/\d[\d.,]*\d|\d/g) ?? []).map((n) => n.replace(/[.,]/g, '')))];
}

/** Nombres « significatifs » (3 chiffres ou plus) : ceux qui identifient vraiment un fait. */
const bigNumbers = (s: string): string[] => numberTokens(s).filter((n) => n.length >= 3);

/** 13483776 → « 13 483 776 » (espaces simples). */
export const fmtNumber = (n: number): string => (Math.abs(n) >= 1000 ? Math.round(n).toLocaleString('fr-FR').replace(/[  ]/g, ' ') : String(Math.round(n * 100) / 100).replace('.', ','));

// ---------- Comparaisons ----------

const CMP_UP = String.raw`supérieur(?:e)?s?|plus (?:élevé|haut|grand)(?:e)?s?|au[- ]dessus|meilleur(?:e)?s?|dépasse[nt]*|excède[nt]*`;
const CMP_DOWN = String.raw`inférieur(?:e)?s?|plus (?:bas|basse|faible|petit)(?:e)?s?|en[- ]dessous|au[- ]dessous|moins (?:élevé|bon)(?:e)?s?`;
const CMP = `(?:${CMP_UP}|${CMP_DOWN})`;
const CMP_RE = new RegExp(String.raw`(?<![\p{L}])${CMP}(?![\p{L}])`, 'iu');
const CMP_RE_G = new RegExp(String.raw`(?<![\p{L}])${CMP}(?![\p{L}])`, 'giu');
const CMP_UP_RE = new RegExp(String.raw`^(?:${CMP_UP})$`, 'iu');
/** Une comparaison et tout ce qui la suit dans la phrase, avec son amorce (« , ce qui est », « est »…). */
const CMP_CLAUSE = new RegExp(String.raw`(?:,\s*)?(?:(?:ce qui|qui|soit|et|mais)\s+)?(?:(?:est|sont|reste|restent|sera|serait)\s+)?(?:(?:légèrement|nettement|bien|très|largement|beaucoup)\s+)?(?<![\p{L}])${CMP}(?![\p{L}])[^.;\n]*`, 'giu');

const unbold = (s: string): string => s.replace(/\*\*(.+?)\*\*/g, '$1');

/** Vrai / faux si la phrase compare deux nombres (tous les nombres cités après le mot doivent aller dans le même sens) ; null si invérifiable. */
export function verifyComparison(sentence: string): boolean | null {
  const s = unbold(sentence).replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, ' ').replace(/\(https?:[^)]*\)/g, ' ');
  const m = CMP_RE.exec(s);
  if (!m) return null;
  const before = numberValues(s.slice(0, m.index));
  if (!before.length) return null;
  const a = before[before.length - 1];
  // Les nombres de la suite, jusqu'à la comparaison suivante : chacun doit confirmer le sens du premier mot.
  const rest = s.slice(m.index + m[0].length);
  const next = CMP_RE.exec(rest);
  const seg = next ? rest.slice(0, next.index) : rest;
  const after = numberValues(seg);
  if (!after.length) return null;
  const up = CMP_UP_RE.test(m[0].trim());
  return after.every((b) => (up ? a > b : a < b));
}

function numberValues(s: string): number[] {
  const t = s.replace(/\d+(?:e|è|ème|er|th|st|nd|rd)(?![\p{L}\d])/giu, ' ').replace(/(\d)[   ](?=\d{3}(?!\d))/g, '$1');
  return (t.match(/\d[\d.,]*\d|\d/g) ?? []).map((x) => parseNumber(x)).filter((x): x is number => x !== null);
}

/** Phrases (ou puces) d'un texte qui comparent des nombres, avec le verdict (true / false / null = invérifiable). */
export function comparisonsIn(text: string): { sentence: string; ok: boolean | null }[] {
  const out: { sentence: string; ok: boolean | null }[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    for (const sentence of line.split(/(?<=[.!?])\s+(?=[\p{Lu}\d*[])/u)) {
      if (CMP_RE.test(sentence)) out.push({ sentence: sentence.trim(), ok: verifyComparison(sentence) });
    }
  }
  return out;
}

/** Retire la comparaison d'une phrase (« …, ce qui est inférieur à la moyenne de 20,4 min » → « … »). */
export function stripComparisonClause(sentence: string): string {
  return unbold(sentence).replace(CMP_CLAUSE, '').replace(/\s+([,.;:])/g, '$1').replace(/[,;:]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Texte du modèle : les comparaisons de nombres que le code peut confirmer sont gardées, les autres (fausses ou invérifiables)
 * sont retirées de la phrase ; une phrase qui n'a plus de sens sans elle disparaît.
 */
export function sanitizeComparisons(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => {
      if (!CMP_RE.test(line)) return line;
      const prefix = /^(\s*(?:[-*]\s+(?:\[[ xX]\]\s+)?|#{1,6}\s+|\d+[.)]\s+)?)/.exec(line)?.[1] ?? '';
      const body = line.slice(prefix.length);
      const kept = body.split(/(?<=[.!?])\s+(?=[\p{Lu}\d*[])/u).map((sentence) => {
        if (!CMP_RE.test(sentence) || !/\d/.test(sentence)) return sentence;
        if (verifyComparison(sentence) === true) return sentence;
        removed.push(sentence.trim());
        const clean = stripComparisonClause(sentence);
        const bare = clean.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]|[*_`]/g, '').trim();
        if (bare.length < 25) return '';
        return /[.!?]$/.test(clean) || !/[.!?]$/.test(sentence.trim()) ? clean : `${clean}.`;
      });
      const joined = kept.filter(Boolean).join(' ').trim();
      return joined ? `${prefix}${joined}` : '';
    });
  return { text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed };
}

// ---------- Unités monétaires ----------

const CUR_BEFORE = /[$€]\s?(\d[\d.,]*\d|\d)(?:\s?(?:[kKmM]|millions?|thousand|mille)\b)?/g;
const CUR_AFTER = /(\d[\d.,]*\d|\d)(?:\s?(?:[kKmM]|millions?|thousand|mille)\b)?\s?(?:[$€]|dollars?|euros?|usd|eur|bucks)(?![\p{L}])/giu;

/** Nombres que `corpus` (texte de la vidéo, texte des écrans) écrit réellement avec une monnaie réelle ($, €, dollars, euros). */
export function currencyNumbers(corpus: string): Set<string> {
  const known = new Set<string>();
  const t = String(corpus ?? '').replace(/(\d)[   ](?=\d{3}(?!\d))/g, '$1');
  for (const re of [CUR_BEFORE, CUR_AFTER]) {
    re.lastIndex = 0;
    for (const m of t.matchAll(re)) {
      const raw = m[1].replace(/[.,]/g, '');
      known.add(raw);
      // « 51 thousand dollars » s'écrit aussi « 51 000 $ » : l'échelle est acceptée.
      const base = parseNumber(m[1]);
      const mult = /million|\d\s?m/i.test(m[0]) ? 1e6 : /thousand|mille|\d\s?k/i.test(m[0]) ? 1e3 : 1;
      if (base !== null && mult > 1) known.add(String(Math.round(base * mult)));
    }
  }
  return known;
}

/** Retire le « $ » / « € » / « dollars » collé à un nombre que la source n'écrit jamais avec une monnaie réelle (unité inventée). */
export function stripInventedCurrency(text: string, corpus: string): { text: string; removed: string[] } {
  const known = currencyNumbers(corpus);
  const removed: string[] = [];
  const src = String(text ?? '').replace(/(\d)[   ](?=\d{3}(?!\d))/g, '$1');
  const fix = (re: RegExp, build: (num: string, rest: string) => string, s: string): string =>
    s.replace(re, (all: string, num: string) => {
      if (known.has(num.replace(/[.,]/g, ''))) return all;
      removed.push(all.trim());
      return build(num, all);
    });
  let out = fix(new RegExp(CUR_BEFORE.source, 'g'), (_n, all) => all.replace(/[$€]\s?/, ''), src);
  out = fix(new RegExp(CUR_AFTER.source, 'giu'), (_n, all) => all.replace(/\s?(?:[$€]|dollars?|euros?|usd|eur|bucks)(?![\p{L}])/iu, ''), out);
  return { text: removed.length ? out : String(text ?? ''), removed };
}

// ---------- Tableaux lus sur les écrans ----------

export interface ScreenSource {
  time: number;
  /** Description de l'image : « Type : … / Texte : … ». */
  text: string;
}

export interface ScreenTable {
  time: number;
  /** Lignes de texte qui précèdent le tableau sur l'écran (titre, réglages), telles que lues. */
  pre: string[];
  /** Lignes du tableau Markdown, telles que lues (seul un symbole monétaire contredit par la ligne est retiré). */
  lines: string[];
  header: string[];
  rows: string[][];
  /** Corrections faites par le code (symbole retiré…), à signaler sous le tableau. */
  notes: string[];
}

const splitRow = (line: string): string[] => {
  const t = line.trim().replace(/^\|/, '').replace(/\|\s*$/, '');
  return t.split('|').map((c) => c.trim());
};
const isSeparator = (line: string): boolean => /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/.test(line.trim());
const CUR_CELL = /^([$€])\s?(\d[\d.,]*)$/;
const PLAIN_NUM = /^\d[\d.,]*$/;

/** Dans une ligne, un « $ » devant une valeur alors que les valeurs de comparaison de la même ligne n'en ont pas : symbole lu à tort (une icône de monnaie de jeu), retiré. */
function repairCurrency(cells: string[]): string[] {
  if (cells.filter((c) => PLAIN_NUM.test(c)).length < 2) return cells;
  return cells.map((c) => CUR_CELL.exec(c)?.[2] ?? c);
}

const isRow = (l: string): boolean => l.trim().startsWith('|') && !isSeparator(l);

/** Texte d'écran avec les symboles monétaires inventés retirés des lignes de tableau (le reste du texte est inchangé). */
export function repairScreenText(text: string): string {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => {
      if (!isRow(l)) return l;
      const cells = splitRow(l);
      const fixed = repairCurrency(cells);
      return fixed.some((c, i) => c !== cells[i]) ? `| ${fixed.join(' | ')} |` : l;
    })
    .join('\n');
}

const RANK_LINE = /^\d+(?:st|nd|rd|th)$/i;
const PCT_LINE = /^(\d+(?:st|nd|rd|th))\s+(\S.*)$/i;
const VALUE_LINE = /^(\d[\d.,]*\s?(?:%|[A-Za-z]{1,8})?)(?:\s*([↑↓▲▼]\s?\d[\d.,]*\s?%))?$/;

/**
 * Le modèle de vision écrit parfois un tableau de statistiques en blocs empilés (« nom / valeur ↑ variation / 80th / 50th x / 90th y »)
 * au lieu d'un tableau Markdown. Deux blocs de suite ou plus sont remis en tableau, sans changer un seul chiffre ni un seul mot lu.
 */
export function stackedToMarkdown(lines: string[]): string[] {
  const idx = lines.map((l, i) => ({ l: l.trim(), i })).filter((x) => x.l);
  type Entry = { name: string; value: string; delta: string; rank: string; pct: string[][]; from: number; to: number };
  const entryAt = (k: number): Entry | null => {
    const name = idx[k]?.l;
    if (!name || /^\d/.test(name) || name.startsWith('|') || name.length > 60) return null;
    const v = VALUE_LINE.exec(idx[k + 1]?.l ?? '');
    if (!v) return null;
    let n = k + 2;
    let rank = '';
    if (RANK_LINE.test(idx[n]?.l ?? '')) rank = idx[n++].l;
    const pct: string[][] = [];
    while (n < idx.length) {
      const p = PCT_LINE.exec(idx[n].l);
      if (!p) break;
      pct.push([p[1], p[2]]);
      n++;
    }
    if (!pct.length) return null;
    return { name, value: v[1].trim(), delta: v[2]?.trim() ?? '', rank, pct, from: k, to: n };
  };
  const out: string[] = [];
  let pos = 0;
  for (let k = 0; k < idx.length; ) {
    const run: Entry[] = [];
    for (let e = entryAt(k); e; e = entryAt(e.to)) run.push(e);
    if (run.length < 2) {
      k++;
      continue;
    }
    const first = idx[run[0].from].i;
    out.push(...lines.slice(pos, first));
    const labels = run[0].pct.map((p) => p[0]);
    out.push(`| Indicateur | Valeur | Variation | Position | ${labels.join(' | ')} |`, `|${'---|'.repeat(4 + labels.length)}`);
    for (const e of run) out.push(`| ${e.name} | ${e.value} | ${e.delta} | ${e.rank} | ${labels.map((_, c) => e.pct[c]?.[1] ?? '').join(' | ')} |`);
    pos = idx[run[run.length - 1].to - 1].i + 1;
    k = run[run.length - 1].to;
  }
  out.push(...lines.slice(pos));
  return out;
}

/** Tableaux Markdown (colonnes d'origine) des descriptions d'écran : au plus `max`, sans doublon. */
export function parseScreenTables(screens: ScreenSource[], max = 4): ScreenTable[] {
  const out: ScreenTable[] = [];
  const seen = new Set<string>();
  for (const s of screens) {
    const all = String(s.text ?? '').split(/\r?\n/).map((l) => l.trimEnd());
    const start = all.findIndex((l) => /^Texte\s*:/i.test(l.trim()));
    const body = stackedToMarkdown(start >= 0 ? [all[start].replace(/^\s*Texte\s*:\s*/i, ''), ...all.slice(start + 1)] : all.filter((l) => !/^Type\s*:/i.test(l.trim())));
    let from = 0;
    for (let i = 0; i < body.length; i++) {
      if (!body[i].trim().startsWith('|') || !body[i + 1] || !isSeparator(body[i + 1])) continue;
      let j = i + 2;
      while (j < body.length && body[j].trim().startsWith('|')) j++;
      const rawRows = body.slice(i + 2, j);
      if (!rawRows.length) {
        i = j;
        continue;
      }
      const header = splitRow(body[i]);
      const rows = rawRows.map((l) => repairCurrency(splitRow(l)));
      const lines = [body[i].trim(), body[i + 1].trim(), ...rawRows.map((l, k) => (rows[k].join('|') === splitRow(l).join('|') ? l.trim() : `| ${rows[k].join(' | ')} |`))];
      const notes: string[] = [];
      rawRows.forEach((l, k) => {
        if (splitRow(l).some((c, x) => c !== rows[k][x])) notes.push(`symbole monétaire retiré dans la ligne « ${rows[k][0] || `n° ${k + 1}`} » : les valeurs de comparaison de la même ligne n’en ont pas.`);
        for (const c of rows[k]) {
          const drop = /^[↓▼]\s?(\d[\d.,]*)\s?%$/.exec(c);
          if (drop && (parseNumber(drop[1]) ?? 0) > 100) notes.push(`valeur douteuse dans la ligne « ${rows[k][0] || `n° ${k + 1}`} » : « ${c} » (une baisse ne peut pas dépasser 100 %, point décimal probablement perdu à la lecture de l’image : à vérifier sur l’image).`);
        }
      });
      const pre = body.slice(from, i).map((l) => l.trim()).filter((l) => l && !l.startsWith('|')).slice(-6);
      from = j;
      const key = lines.join('\n');
      i = j - 1;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ time: s.time, pre, lines, header, rows, notes });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Lecture d'un tableau « indicateur | valeur | … | 50e | 90e » : positions par rapport à la médiane et au 90e percentile, CALCULÉES sur les nombres. */
export function tableReading(t: ScreenTable): string[] {
  const h = t.header.map((c) => plain(c));
  const iMed = h.findIndex((c) => /(^|\D)50(\D|$)|median|mediane/.test(c));
  if (iMed < 0) return [];
  const iP90 = h.findIndex((c) => /(^|\D)90(\D|$)/.test(c));
  let iVal = h.findIndex((c) => /^(valeur|value|actuel|current|score|resultat)/.test(c));
  if (iVal < 0) iVal = 1;
  if (iVal === iMed || iVal === iP90) return [];
  const out: string[] = [];
  for (const r of t.rows) {
    const v = parseNumber(r[iVal] ?? '');
    const med = parseNumber(r[iMed] ?? '');
    if (v === null || med === null) continue;
    const pos = (x: number, ref: number, name: string, cell: string): string => `${x > ref ? 'au-dessus' : x < ref ? 'en dessous' : 'au niveau'} ${name} (${cell})`;
    const parts = [pos(v, med, 'de la médiane', r[iMed])];
    const p90 = iP90 >= 0 ? parseNumber(r[iP90] ?? '') : null;
    if (p90 !== null) parts.push(pos(v, p90, 'du 90e percentile', r[iP90]));
    out.push(`- ${r[0]} : ${r[iVal]} — ${parts.join(', ')}`);
  }
  return out;
}

/** Bloc Markdown d'un tableau d'écran : légende, texte de l'écran, tableau recopié, lecture calculée. */
export function renderScreenTable(t: ScreenTable): string {
  const out = [`**Écran à [${formatTime(t.time)}]** — tableau recopié tel qu’affiché à l’image (colonnes d’origine, aucune reformulation).`, ''];
  if (t.pre.length) out.push(...t.pre.map((l) => `> ${l}`), '');
  out.push(...t.lines, '');
  const reading = tableReading(t);
  if (reading.length) out.push('Lecture calculée par le code (nombres comparés tels quels) :', ...reading, '');
  for (const n of t.notes) out.push(`*Correction du code : ${n}*`, '');
  return out.join('\n').trim();
}

/** Tous les nombres d'un ensemble de tableaux (pour retirer des chiffres clés ce qui y figure déjà). */
export function tableNumbers(tables: ScreenTable[]): Set<string> {
  const s = new Set<string>();
  for (const t of tables) for (const n of numberTokens(t.lines.join(' '))) s.add(n);
  return s;
}

// ---------- Faits : constats nettoyés, détails d'interface, doublons ----------

/** Un fait dont la phrase compare deux nombres : la comparaison est retirée (les valeurs restent), jamais recopiée telle quelle. */
export function cleanFactText(fait: string): string {
  if (!CMP_RE.test(fait) || !/\d/.test(fait)) return fait;
  const clean = stripComparisonClause(fait);
  return clean.length >= 12 ? clean : fait;
}

/** Détail d'interface sans valeur pour refaire la même chose (solde d'un compte, nombre de faces d'un modèle, code, minimum). */
const DETAIL_RE = /(?<![\p{L}])(?:solde|balance|faces?|sommets?|vertices|vertex|polygones?|triangles?)(?![\p{L}])/iu;

export function isDetailFact(f: Pick<Fact, 'fait' | 'valeurs'>): boolean {
  if (DETAIL_RE.test(f.fait)) return true;
  if (f.valeurs.some((v) => /^[A-Z]{1,4}-[A-Z0-9]{3,}$/.test(v.trim()))) return true;
  const nums = f.valeurs.map((v) => parseNumber(v)).filter((n): n is number => n !== null);
  return nums.length > 0 && nums.every((n) => n === 0);
}

const words = (s: string): Set<string> => new Set(plain(s).replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 3));
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}

/** Deux faits disent-ils le même chiffre ? (un nombre significatif commun, et même étape, ou même sujet, ou moins d'une minute d'écart) */
export function sameFigure(a: Fact, b: Fact): boolean {
  const na = new Set(bigNumbers(`${a.valeurs.join(' ')} ${a.fait}`));
  const nb = new Set(bigNumbers(`${b.valeurs.join(' ')} ${b.fait}`));
  const shared = [...nb].filter((n) => na.has(n));
  if (!shared.length) return false;
  // Un fait qui porte d'autres nombres que l'autre (« entre 50 000 et 100 000 » face à « 100 000 par jour ») dit autre chose : doublon seulement si très proche dans le temps.
  const sameSet = shared.length === na.size && shared.length === nb.size;
  if (!sameSet) return Math.abs(a.sec - b.sec) <= 60 && jaccard(words(a.fait), words(b.fait)) >= 0.3;
  return (a.etape && a.etape === b.etape) || Math.abs(a.sec - b.sec) <= 60 || jaccard(words(a.fait), words(b.fait)) >= 0.12;
}

// ---------- Actions : uniquement des actions à faire ----------

export const ACTION_TYPES = ['methode', 'reglage', 'conseil', 'avertissement'] as const;

const NOT_INFINITIVE = new Set(['autre', 'autres', 'entre', 'notre', 'votre', 'chiffre', 'titre', 'centre', 'ordre', 'outre', 'contre', 'theatre', 'chambre', 'membre', 'nombre', 'ombre', 'sucre', 'cadre', 'livre', 'genre', 'monde', 'pire', 'serre', 'terre', 'verre', 'maitre', 'lettre', 'hiver', 'soir']);
const NOT_ACTION_START = /^(?:le|la|les|l['’]|un|une|des|du|de|d['’]|ce|cette|ces|mon|ton|son|ma|ta|sa|il|elle|on|ils|elles|le jeu|les joueurs|l['’]auteur|le créateur)(?![\p{L}])/iu;

/** Le premier mot est-il un verbe à l'infinitif (« Lancer », « Régler », « Étudier »…) ? */
export function startsWithInfinitive(line: string): boolean {
  const text = unbold(line).replace(/^\s*(?:[-*]\s+)?(?:\[[ xX]\]\s*)?/, '').replace(/^["«“'‘(]+/, '').trim();
  if (!text || NOT_ACTION_START.test(text)) return false;
  const first = /^[\p{L}'’-]+/u.exec(text)?.[0] ?? '';
  const w = plain(first);
  if (w.length < 4 || NOT_INFINITIVE.has(w)) return false;
  return /(?:er|ir|re|oir)$/.test(w);
}

const stems = (s: string): Set<string> => new Set(plain(s).replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 4).map((w) => w.slice(0, 5)));

/** Horodatages [m:ss] d'une ligne, en secondes. */
function stampsOf(line: string): number[] {
  return [...line.matchAll(/\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]/g)].map((m) => (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]));
}

/** La ligne d'action vient-elle d'un fait de type méthode / réglage / conseil / avertissement proche de son horodatage ? */
export function actionHasSource(line: string, facts: Fact[], radius = 15): boolean {
  const stamps = stampsOf(line);
  if (!stamps.length) return false;
  const text = line.replace(/\[[^\]]*\]/g, ' ');
  const ls = stems(text);
  const lnum = new Set(bigNumbers(text));
  for (const f of facts) {
    if (!(ACTION_TYPES as readonly string[]).includes(f.type) || isDetailFact(f)) continue;
    if (!stamps.some((t) => Math.abs(t - f.sec) <= radius)) continue;
    const fs = stems(`${f.fait} ${f.valeurs.join(' ')}`);
    let n = 0;
    for (const w of ls) if (fs.has(w)) n++;
    if (n >= 2 || (n >= 1 && bigNumbers(`${f.fait} ${f.valeurs.join(' ')}`).some((x) => lnum.has(x)))) return true;
  }
  return false;
}

/**
 * Section « Actions par étape » du modèle → uniquement des cases à cocher à l'infinitif, reliées à un fait d'action ;
 * un constat (« Le jeu a eu… », « a coûté… ») ou un chiffre sans action est retiré, un titre d'étape vide aussi.
 */
export function filterActions(md: string, facts: Fact[]): { text: string; kept: number; dropped: string[] } {
  const dropped: string[] = [];
  const out: string[] = [];
  let heading = '';
  let kept = 0;
  for (const raw of String(md ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const h = /^#{3,4}\s+(.+)$/.exec(line.trim());
    if (h) {
      heading = `### ${unbold(h[1]).trim()}`;
      continue;
    }
    if (!/^\s*[-*]\s/.test(line)) continue;
    const body = line.replace(/^\s*[-*]\s+(?:\[[ xX]\]\s*)?/, '').trim();
    if (!body) continue;
    if (!startsWithInfinitive(body) || !actionHasSource(body, facts)) {
      dropped.push(body);
      continue;
    }
    if (heading) {
      if (out.length) out.push('');
      out.push(heading);
      heading = '';
    }
    out.push(`- [ ] ${body}`);
    kept++;
  }
  return { text: out.join('\n'), kept, dropped };
}

// ---------- Prudence : sans doublon, titre calculé ----------

export type PrudenceKind = 'titre' | 'survivant' | 'preuve' | 'sponsor' | 'autre';

/** Rubrique d'une puce de prudence (d'après son intitulé en gras, sinon son texte). */
export function prudenceKind(bullet: string): PrudenceKind {
  const label = /^\s*[-*]\s*\*\*([^*]+)\*\*/.exec(bullet)?.[1];
  for (const s of label ? [label, bullet] : [bullet]) {
    const t = plain(s);
    if (/titre|promesse|clickbait|exager/.test(t)) return 'titre';
    if (/survivant|essais? rate|echecs?/.test(t)) return 'survivant';
    if (/non prouve|aucune preuve|sans preuve|causal|affirmation/.test(t)) return 'preuve';
    if (/sponsor|affili|partenariat|promo(?:tion|u)|reduction|publicite|offert/.test(t)) return 'sponsor';
  }
  return 'autre';
}

const MAX_PER_KIND: Record<PrudenceKind, number> = { titre: 1, survivant: 1, preuve: 2, sponsor: 1, autre: 3 };

/** Puces d'un texte (une puce = sa ligne et ses lignes de suite indentées). */
function bulletsOf(md: string): string[] {
  const out: string[] = [];
  for (const line of String(md ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s*[-*]\s/.test(line) && !/^\s{2,}/.test(line)) out.push(line.trim());
    else if (out.length) out[out.length - 1] += ` ${line.trim()}`;
    else out.push(`- ${line.trim()}`);
  }
  return out;
}

/** Retire les puces redondantes : une seule par rubrique (sponsor, titre, survivant), et celles qui disent presque la même chose. */
export function dedupeBullets(md: string, dropKinds: PrudenceKind[] = []): { text: string; dropped: string[] } {
  const kept: { b: string; kind: PrudenceKind; w: Set<string> }[] = [];
  const dropped: string[] = [];
  for (const b of bulletsOf(md)) {
    let kind = prudenceKind(b);
    // Une puce dont l'intitulé est le nom d'une marque déjà citée dans une puce « sponsor » parle du même sponsor.
    if (kind === 'autre') {
      const label = /^\s*[-*]\s*\*\*([^*]+)\*\*/.exec(b)?.[1] ?? '';
      const brands = label.match(/\p{Lu}[\p{L}\d]{3,}/gu) ?? [];
      if (brands.some((n) => kept.some((k) => k.kind === 'sponsor' && k.b.includes(n)))) kind = 'sponsor';
    }
    const w = words(b);
    const count = kept.filter((k) => k.kind === kind).length;
    if (dropKinds.includes(kind) || count >= MAX_PER_KIND[kind] || kept.some((k) => jaccard(k.w, w) >= 0.5)) {
      dropped.push(b);
      continue;
    }
    kept.push({ b, kind, w });
  }
  return { text: kept.map((k) => k.b).join('\n'), dropped };
}

const MONEY_WORDS = /robux|r\$|coins?|gems?|gold|v-bucks|vbucks|diamonds?/i;
const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/** Montant annoncé dans un titre : « $10M » → { amount: 10e6, real: true }, « 10M Robux » → { amount: 10e6, real: false }. */
export function titleAmount(title: string): { amount: number; real: boolean; text: string } | null {
  const real = /([$€])\s?(\d[\d.,]*)\s?([kKmMbB])?(?![\p{L}\d])/u.exec(title);
  const game = /(\d[\d.,]*)\s?([kKmMbB])\b\s*(?:robux|r\$|coins?|gems?|gold)/iu.exec(title);
  const hit = real ?? game;
  if (!hit) return null;
  const base = parseNumber(real ? real[2] : game![1]);
  const suf = (real ? real[3] : game![2])?.toLowerCase();
  if (base === null) return null;
  return { amount: base * (suf ? SUFFIX[suf] : 1), real: !!real, text: hit[0].trim() };
}

const scaleOf = (m: string): number => (/million|\d\s?m\b/i.test(m) ? 1e6 : /thousand|mille|\d\s?k\b/i.test(m) ? 1e3 : 1);

/** Plus grand nombre écrit avec la monnaie de jeu (« 13,483,776 Robux »), ou avec une monnaie réelle (« $51,000 », « 51K $ »). */
function bestAmount(facts: Fact[], kind: 'game' | 'real'): { n: number; f: Fact } | null {
  let best: { n: number; f: Fact } | null = null;
  const res = kind === 'game'
    ? [/(\d[\d.,]*\d|\d)(?:\s?(?:[kKmM]|millions?|thousand|mille)\b)?\s?(?:robux|r\$)/giu]
    : [new RegExp(CUR_BEFORE.source, 'giu'), new RegExp(CUR_AFTER.source, 'giu')];
  for (const f of facts) {
    const text = `${f.fait} ; ${f.valeurs.join(' ; ')}`.replace(/(\d)[\u00a0\u202f ](?=\d{3}(?!\d))/g, '$1');
    for (const re of res) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        const base = parseNumber(m[1]);
        if (base === null) continue;
        const n = base * scaleOf(m[0]);
        if (!best || n > best.n) best = { n, f };
      }
    }
  }
  return best;
}

/**
 * Ligne « titre » CALCULÉE : quand le titre annonce un montant avec une monnaie réelle ($, €) mêlée à une monnaie de jeu,
 * on compare ce montant aux totaux donnés par la vidéo (jeu et réel), avec les nombres et leurs horodatages. Jamais écrite par le modèle.
 */
export function titleClaimLine(title: string, facts: Fact[]): string | null {
  const promise = titleAmount(title);
  if (!promise || !MONEY_WORDS.test(title) || !/[$€]/.test(title)) return null;
  const game = bestAmount(facts, 'game');
  const real = bestAmount(facts, 'real');
  if (!game || !real) return null;
  const P = promise.amount;
  const ratio = P / real.n;
  const gameVsTitle = game.n >= P ? `en Robux le total (${fmtNumber(game.n)}) atteint ou dépasse ${fmtNumber(P)}` : `même en Robux le total (${fmtNumber(game.n)}) n’atteint pas ${fmtNumber(P)}`;
  const realVsTitle = real.n >= P ? `en dollars le total (${fmtNumber(real.n)} $) atteint ${fmtNumber(P)}` : `en dollars la vidéo donne ${fmtNumber(real.n)} $, soit environ ${fmtNumber(Math.round(ratio))} fois moins que ${fmtNumber(P)}`;
  const tail = ratio >= 5 ? ' Le titre joue sur la confusion entre les deux monnaies.' : '';
  return `- **Titre ambigu** : « ${title} » annonce ${promise.text} sans dire clairement la monnaie. Selon la vidéo, ${fmtNumber(game.n)} Robux cumulés [${game.f.t}] valent environ ${fmtNumber(real.n)} $ [${real.f.t}] : ${gameVsTitle} ; ${realVsTitle}.${tail}`;
}

// ---------- Causes non étayées et horodatages décalés dans la rédaction du modèle ----------

/** Extrait de la vidéo situé dans le temps : un paragraphe de la voix (de `from` à `to`) ou un écran lu (`from` = `to`). */
export interface TimedSource {
  from: number;
  to: number;
  text: string;
}

/** Début d'une cause rédigée par le modèle (« grâce aux mises à jour », « à cause de… »), jusqu'à la fin de la phrase ou l'horodatage. */
const CAUSE_RE = /(?:,\s*)?(?<![\p{L}])((?:grâce|grace)\s+(?:à|aux?|a)|à cause (?:de|du|des|d['’])|en raison (?:de|du|des|d['’])|du fait (?:de|du|des|d['’]))(?![\p{L}])([^.;\n[(]*)/giu;

/**
 * Une cause écrite par le modèle (« X grâce à Y ») n'est gardée que si UN fait relie Y à X (mots de la cause, et un mot ou un
 * nombre de la proposition principale) ; sinon la cause est retirée et la constatation seule reste. Aucun lien causal inventé.
 */
export function stripUnsupportedCause(text: string, facts: Fact[]): { text: string; removed: string[] } {
  const removed: string[] = [];
  const out = String(text ?? '')
    .split(/\r?\n/)
    .map((line) =>
      line.replace(CAUSE_RE, (all: string, _lead: string, cause: string, offset: number) => {
        const main = line.slice(0, offset).replace(/\[[^\]]*\]/g, ' ');
        const cs = stems(cause);
        if (!cs.size) return all;
        const ms = stems(main);
        const mn = new Set(bigNumbers(main));
        const need = Math.max(1, Math.ceil(cs.size * 0.6));
        const supported = facts.some((f) => {
          const t = `${f.fait} ${f.valeurs.join(' ')}`;
          const fs = stems(t);
          let c = 0;
          for (const w of cs) if (fs.has(w)) c++;
          if (c < need) return false;
          let m = 0;
          for (const w of ms) if (fs.has(w)) m++;
          return m >= 1 || bigNumbers(t).some((n) => mn.has(n));
        });
        if (supported) return all;
        removed.push(all.trim());
        return '';
      }),
    )
    .map((l) => l.replace(/\s+(\[\d)/g, ' $1').replace(/\s+$/g, (s) => (s.includes('\n') ? s : '')));
  return { text: out.join('\n'), removed };
}

/**
 * Un nombre écrit par le modèle avec un horodatage où il n'est jamais dit ni affiché (à 30 s près) est rattaché à l'endroit le plus
 * proche où la vidéo le donne vraiment ; si la vidéo ne le donne nulle part, la ligne est laissée telle quelle.
 */
export function fixTimestamps(text: string, sources: TimedSource[]): { text: string; fixed: string[] } {
  const fixed: string[] = [];
  const prepared = sources.map((s) => ({ ...s, nums: new Set(bigNumbers(s.text)) }));
  const out = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => {
      if (!stampsOf(line).length) return line;
      // Chaque horodatage ne répond que des nombres écrits juste avant lui (depuis l'horodatage précédent) : une ligne qui énumère
      // plusieurs chiffres « X [1:33], Y [2:19] » ne mélange pas les segments.
      let last = 0;
      let res = '';
      for (const m of line.matchAll(/\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]/g)) {
        const idx = m.index ?? 0;
        const nums = bigNumbers(line.slice(last, idx).replace(/\[[^\]]*\]/g, ' '));
        const at = (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
        const gap = (x: { from: number; to: number }): number => (at < x.from ? x.from - at : at > x.to ? at - x.to : 0);
        const has = nums.length ? prepared.filter((x) => nums.some((n) => x.nums.has(n))) : [];
        let stamp = m[0];
        if (has.length && !has.some((x) => gap(x) <= 30)) {
          const best = has.reduce((a, b) => (gap(b) < gap(a) ? b : a));
          stamp = `[${formatTime(Math.round(best.from))}]`;
          fixed.push(`${m[0]} → ${stamp}`);
        }
        res += line.slice(last, idx) + stamp;
        last = idx + m[0].length;
      }
      return res + line.slice(last);
    });
  return { text: out.join('\n'), fixed };
}

// ---------- Couverture : un fait important doit figurer dans la fiche ----------

/**
 * Faits importants (importance ≥ `min`, hors anecdotes et détails d'interface) dont la fiche ne dit rien : ni leurs nombres
 * (tous), ni, pour un fait sans nombre, une ligne qui reprend l'essentiel de ses mots à proximité de son horodatage.
 */
export function uncoveredFacts(facts: Fact[], md: string, min = 4): Fact[] {
  const lines = md.split(/\r?\n/).map((l) => ({ stamps: stampsOf(l), stems: stems(l.replace(/\[[^\]]*\]/g, ' ')) }));
  const mdNums = new Set(numberTokens(md.replace(/\[[^\]]*\]/g, ' ')));
  return facts.filter((f) => {
    if (f.importance < min || f.type === 'anecdote' || isDetailFact(f)) return false;
    const t = `${f.fait} ${f.valeurs.join(' ')}`;
    const nums = bigNumbers(t);
    if (nums.length) return !nums.every((n) => mdNums.has(n));
    const fs = stems(t);
    if (!fs.size) return false;
    const need = fs.size === 1 ? 1 : Math.max(2, Math.ceil(fs.size * 0.5));
    return !lines.some((l) => {
      if (l.stamps.length && !l.stamps.some((s) => Math.abs(s - f.sec) <= 30)) return false;
      let c = 0;
      for (const w of fs) if (l.stems.has(w)) c++;
      return c >= need;
    });
  });
}
