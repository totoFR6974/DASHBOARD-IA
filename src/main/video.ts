// Module Vidéo : transforme un lien YouTube (ou un fichier vidéo local) en une FICHE Markdown légère, pour qu'une IA
// n'ingère jamais la vidéo entière. Tout est local et gratuit : yt-dlp, ffmpeg, Whisper (dictée du hub), Ollama.
//
// Pipeline (chaque étape est annulable) :
//  1. métadonnées (yt-dlp : titre, chaîne, durée, chapitres, description courte) ;
//  2. texte : sous-titres manuels, sinon automatiques (nettoyés des doublons « roulants »), sinon audio + Whisper ;
//  3. images clés : vidéo ≤ 720p, images choisies là où la voix parle d'un écran (statistiques, réglages, chiffres) puis
//     aux changements de scène (ffmpeg), 6 à 24 vignettes ;
//  4. lecture du TEXTE des images par le modèle vision d'Ollama (il recopie, il ne décrit pas) ;
//  5. passe 1 : faits JSON par morceau de 3 à 5 min ou par chapitre (modèle de rédaction, sans réflexion) ;
//  6. passe 2 : faits d'importance ≥ 3, sans doublon, rangés par étape, fiche à 6 sections (tableaux écrits par le code) ;
//  7. fiche Markdown rangée dans <données>/videos/<id>/ (cache : les faits sont gardés, une nouvelle demande ne refait que la passe 2).
//
// Sans Electron (testable hors de l'appli) : les fonctions pures sont exportées et vérifiées par le selftest.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { TranscribeSegment } from '../shared/types';
import { writeFileAtomic } from './atomic-write';
import { killProcessTree, treeSpawnOptions } from './platform';
import { toolEnv, type VideoTools } from './video-tools';
import { formatTime, parseTimestamp, timeLink, TS, youtubeId } from './video-time';
import {
  assembleFiche,
  chunkForFacts,
  CTX_LEVELS,
  EXTRACT_SYSTEM,
  extractPrompt,
  type Fact,
  FACTS_PREDICT,
  FACTS_SCHEMA,
  FACTS_VERSION,
  factLine,
  fallbackParts,
  fallbackQueries,
  FICHE_VERSION,
  type FicheSections,
  finalizeParts,
  fitFacts,
  groundProject,
  mergeNoteHits,
  MIN_CHARS_FOR_SECOND_EXTRACTION,
  minImportanceOf,
  NO_PROJECT_LINK,
  type NoteHit,
  notesQueriesPrompt,
  parseFacts,
  parseQueries,
  parseSynthesis,
  projectPrompt,
  screenCueScore,
  sanitizeFacts,
  type ScreenText,
  selectFacts,
  SYNTH_PREDICT,
  SYNTH_PREDICT_THINK,
  SYNTH_SYSTEM,
  synthesisPrompt,
  unionFacts,
  type SynthesisParts,
  type SynthPart,
  toolSummary,
  ungroundedNumbers,
} from './video-facts';
import { CLAUDE_SYNTH_CACHE_TAG, claudeSynthesisCall, type ClaudeSynth, type ClaudeSynthState } from './video-synth-claude';
import { parseScreenTables, repairScreenText, titleClaimLine } from './video-checks';

export { formatTime, parseTimestamp, timeLink, youtubeId };

// ---------- Réglages du pipeline ----------

/** Plafond de la durée transcrite par Whisper (le worker de la dictée traite l'audio par morceaux, mais reste lent sur CPU). */
export const MAX_WHISPER_SECONDS = 60 * 60;
/** Durée audio envoyée à Whisper en une fois (octets : 16 kHz × 2 octets × 300 s ≈ 9,6 Mo). */
export const WHISPER_CHUNK_SECONDS = 300;
/** Seuil de détection de changement de scène (ffmpeg, 0 à 1). */
export const SCENE_THRESHOLD = 0.3;
/** Version du format des images clés et de leur lecture (consigne vision comprise) : la changer invalide le cache des images. */
export const FRAMES_VERSION = 6;
/** Largeur des images clés (pixels) : assez grande pour lire un tableau de statistiques. */
export const FRAME_WIDTH = 1280;
/** Hauteur maximale de la vidéo téléchargée pour en tirer des images (pixels). */
export const VIDEO_MAX_HEIGHT = 720;
/** Contextes du modèle vision (tokens) : une image de 1280 px en coûte environ 1 000. */
export const VISION_CTX_LEVELS = [6144, 4096];
/** Un paragraphe de transcription couvre environ cette durée (secondes). */
export const PARAGRAPH_SECONDS = 30;
/** Résumé renvoyé par l'outil MCP (caractères au plus : quelques centaines de mots). */
export const SUMMARY_MAX_CHARS = 1800;

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg', '.ts', '.3gp']);

// ---------- Types ----------

export interface VideoMeta {
  id: string;
  /** Adresse canonique (YouTube) ou chemin absolu (fichier local). */
  source: string;
  local: boolean;
  title: string;
  channel: string;
  /** Durée en secondes. */
  duration: number;
  description: string;
  chapters: { start: number; title: string }[];
  /** Sous-titres disponibles (clés yt-dlp), pour choisir sans retélécharger. */
  subtitles: string[];
  autoCaptions: string[];
  language: string | null;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export interface Paragraph {
  start: number;
  end: number;
  text: string;
}

export type TranscriptSource = 'manual' | 'auto' | 'whisper';

export interface TranscriptData {
  source: TranscriptSource;
  lang: string | null;
  paragraphs: Paragraph[];
}

export interface SceneChange {
  time: number;
  score: number;
}

export interface PickedFrame {
  time: number;
  score: number;
  /** cue = la voix parle d'un écran / de chiffres ; scene = changement de scène ; regular = complément régulier. */
  kind: 'scene' | 'regular' | 'cue' | 'screen';
}

export interface FrameInfo {
  /** Chemin relatif au dossier de la vidéo (ex. images/f01-t0125.jpg). */
  file: string;
  time: number;
  kind: 'scene' | 'regular' | 'cue' | 'screen';
  /** Texte recopié depuis l'image par le modèle vision (« Type : … / Texte : … »). */
  description?: string;
}

export interface FramesData {
  /** Version du format (FRAMES_VERSION) : absente ou plus ancienne = images à refaire. */
  version?: number;
  items: FrameInfo[];
  /** Modèle vision ayant décrit les images (absent tant qu'aucune description n'existe). */
  model?: string;
}

export type VideoInput = { kind: 'youtube'; id: string; url: string } | { kind: 'file'; id: string; path: string };

export interface VideoProgress {
  stage: 'preparation' | 'texte' | 'images' | 'description' | 'faits' | 'synthese' | 'fiche';
  message: string;
  /** Ligne à garder telle quelle dans l'historique d'activité (tokens, contexte, requêtes) au lieu d'être remplacée par la suivante. */
  log?: boolean;
  done?: number;
  total?: number;
}

export interface VideoResult {
  id: string;
  title: string;
  channel: string;
  source: string;
  duration: number;
  demande?: string;
  /** Chemins absolus. */
  ficheDir: string;
  fichePath: string;
  transcriptionPath: string;
  /** Texte Markdown de la fiche (images en chemins relatifs). */
  markdown: string;
  /** Résumé court (pour l'outil MCP) : la réponse ou le résumé, sans le reste. */
  summary: string;
  images: { path: string; time: number; description: string }[];
  warnings: string[];
  /** Fiche reprise du cache sans aucun calcul. */
  cached: boolean;
  /** Durée et tokens de chaque passe (absent pour une fiche reprise du cache). */
  stats?: PassStat[];
}

/** Durée et tokens d'une passe (somme de ses appels au modèle). */
export interface PassStat {
  pass: string;
  model: string;
  calls: number;
  promptTokens: number;
  evalTokens: number;
  ms: number;
  /** Contexte (num_ctx) du dernier appel. */
  numCtx: number;
  /** Appels dont le prompt remplissait tout le contexte. */
  truncated: number;
}

/** Ce que le pipeline demande à l'hôte (le hub) : tout ce qui dépend d'Ollama, de Whisper ou des réglages. */
export interface VideoHost {
  tools: VideoTools;
  /** <données>/videos */
  dir: string;
  ollamaUrl(): string;
  /** Modèle vision d'Ollama (agent « observateur »), null s'il n'y en a pas. */
  visionModel(): Promise<string | null>;
  /** Modèle de rédaction d'Ollama (agent « rédacteur »), null s'il n'y en a pas. */
  writerModel(): Promise<string | null>;
  /** Modèle choisi pour la synthèse (passe 2) dans les réglages ; null = le modèle de rédaction. */
  synthesisModel?(): Promise<string | null>;
  /** Réglage « Synthèse finale par Claude Haiku » (désactivé par défaut) et l'appel à Claude qui va avec. */
  synthesisClaude?(): boolean;
  claudeSynthesis?: ClaudeSynth;
  /** La transcription locale (Whisper de la dictée) est-elle installée ? */
  whisperReady(): boolean;
  /** Transcrit un morceau d'audio PCM 16 bits, 16 kHz, mono (segments horodatés depuis 0). */
  transcribe(pcm: Buffer, signal: AbortSignal): Promise<TranscribeSegment[]>;
}

export interface AnalyzeOptions {
  /** Demande de l'utilisateur (sinon : résumé structuré). */
  demande?: string;
  /** Extraire et lire des images clés (vrai par défaut). */
  images?: boolean;
  /**
   * Recherche dans les notes de l'utilisateur (une requête par élément, résultats classés). À fournir SEULEMENT si la
   * base de connaissances (📚) de la discussion est active : sans elle, la section « Pour ton projet » est absente.
   */
  notes?: NotesSearch;
  /** Réflexion (think) pour la passe 2. Faux par défaut (voir l'évaluation : plus lent, pas meilleur). */
  think?: boolean;
  /** Passe 2 en deux appels (a : actions et prudence ; b : réponse et 5 lignes) au lieu d'un seul (évaluation). */
  split?: boolean;
  /** Surcharges (évaluation) : modèle de la passe 1 et de la passe 2. */
  factsModel?: string;
  synthesisModel?: string;
  /** Surcharge (évaluation, tests) : passe 2 par Claude Haiku ou non ; absent = le réglage du hub. */
  synthClaude?: boolean;
}

export type NotesSearch = (queries: string[]) => Promise<NoteHit[]>;

// ---------- Validation du lien ou du chemin ----------

export interface FsProbe {
  isFile(path: string): boolean;
  stat(path: string): { size: number; mtimeMs: number };
}

const realFs: FsProbe = {
  isFile: (p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
  stat: (p) => statSync(p),
};

/**
 * Valide l'entrée de l'outil : lien YouTube, ou chemin ABSOLU d'un fichier vidéo existant. Tout le reste est refusé
 * (autres sites, file://, chemins relatifs, extensions inconnues) avec une explication en français.
 */
export function parseVideoInput(raw: string, fsx: FsProbe = realFs): VideoInput {
  let s = String(raw ?? '').trim();
  if (s.length >= 2 && /^(["']).*\1$/.test(s)) s = s.slice(1, -1).trim();
  if (!s) throw new Error('Aucun lien ni fichier vidéo indiqué.');
  if (/^https?:\/\//i.test(s)) {
    const id = youtubeId(s);
    if (!id) throw new Error('Lien refusé : seules les vidéos YouTube sont prises en charge (youtube.com, youtu.be) — ou un fichier vidéo local, par son chemin complet.');
    return { kind: 'youtube', id, url: `https://www.youtube.com/watch?v=${id}` };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) throw new Error('Adresse refusée : seuls les liens YouTube (https) et les chemins de fichiers locaux sont acceptés.');
  if (!isAbsolute(s)) throw new Error('Chemin refusé : donne le chemin COMPLET du fichier vidéo (ou un lien YouTube).');
  const abs = resolve(s);
  if (!VIDEO_EXTS.has(extname(abs).toLowerCase())) throw new Error(`Fichier refusé : « ${basename(abs)} » n'a pas une extension vidéo reconnue (${[...VIDEO_EXTS].join(' ')}).`);
  if (!fsx.isFile(abs)) throw new Error(`Fichier introuvable : ${abs}`);
  const st = fsx.stat(abs);
  // L'identifiant change si le fichier change : le cache ne sert jamais une ancienne version.
  const id = `local-${createHash('sha1').update(`${abs.toLowerCase()}|${st.size}|${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 12)}`;
  return { kind: 'file', id, path: abs };
}

/** Méthode de synthèse choisie dans la commande : « local » (modèle Ollama) ou « haiku » (Claude Haiku). */
export type VideoMethode = 'local' | 'haiku';

/** Mot de méthode (avec ou sans « -- ») → méthode ; null si ce n'en est pas un. */
function methodeOf(word: string): VideoMethode | null {
  const w = word.toLowerCase().replace(/^--?/, '');
  if (w === 'haiku' || w === 'claude') return 'haiku';
  if (w === 'llm' || w === 'local' || w === 'ollama') return 'local';
  return null;
}

/**
 * « /video <lien ou "chemin"> [llm|haiku] [demande] » (alias « /analyse ») → entrée, méthode et demande ; null si ce
 * n'est pas la commande. La méthode peut aussi précéder le lien ; absente = réglage par défaut du module Vidéo.
 */
export function parseVideoCommand(text: string): { input: string; demande: string; methode?: VideoMethode } | null {
  const m = /^\/(?:video|analyse|analyser)(?:\s+([\s\S]*))?$/i.exec(String(text ?? '').trim());
  if (!m) return null;
  let rest = (m[1] ?? '').trim();
  let methode: VideoMethode | undefined;
  const lead = /^(\S+)\s+([\s\S]+)$/.exec(rest);
  if (lead && methodeOf(lead[1])) {
    methode = methodeOf(lead[1])!;
    rest = lead[2].trim();
  }
  if (!rest) return { input: '', demande: '', ...(methode ? { methode } : {}) };
  let input: string;
  let after: string;
  const q = /^(["'])(.+?)\1\s*([\s\S]*)$/.exec(rest);
  if (q) [input, after] = [q[2], q[3].trim()];
  else {
    const sp = rest.search(/\s/);
    [input, after] = sp < 0 ? [rest, ''] : [rest.slice(0, sp), rest.slice(sp + 1).trim()];
  }
  const next = /^(\S+)(?:\s+([\s\S]*))?$/.exec(after);
  if (!methode && next && methodeOf(next[1])) {
    methode = methodeOf(next[1])!;
    after = (next[2] ?? '').trim();
  }
  return { input, demande: after, ...(methode ? { methode } : {}) };
}

// ---------- Horodatages et liens ----------

const TS_MARK = new RegExp(String.raw`\[(${TS})(?:\s*[-–—]\s*(${TS}))?\](?!\()`, 'g');

/** Les marqueurs [m:ss] (ou [m:ss-m:ss]) du texte deviennent des liens [m:ss](…&t=Ns) ; un fichier local garde le marqueur nu. */
export function linkifyTimestamps(md: string, source: string): string {
  return md.replace(TS_MARK, (all, a: string, b?: string) => {
    const sec = parseTimestamp(a);
    if (!Number.isFinite(sec)) return all;
    const link = timeLink(source, sec);
    const label = b ? `${a}–${b}` : a;
    return link ? `[${label}](${link})` : `[${label}]`;
  });
}

// ---------- Sous-titres ----------

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
function decodeEntities(s: string): string {
  return s
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (e) => ENTITIES[e] ?? e)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function vttTime(s: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(s.trim());
  if (!m) return NaN;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

/** Fichier WebVTT → repères (balises <c>, <00:00:01.000> et entités retirées ; les lignes restent séparées par \n). */
export function parseVtt(text: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = /^\s*(\S+)\s+-->\s+(\S+)/.exec(lines[i]);
    if (!m) continue;
    const start = vttTime(m[1]);
    const end = vttTime(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const body = lines
      .slice(i + 1)
      .map((l) => decodeEntities(l.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    if (body) cues.push({ start, end, text: body });
  }
  return cues;
}

/** Fichier srv3 (XML YouTube) → repères. Les <s> d'une même <p> sont recollés. */
export function parseSrv3(xml: string): Cue[] {
  const cues: Cue[] = [];
  const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const t = /\bt="(\d+)"/.exec(m[1]);
    if (!t) continue;
    const d = /\bd="(\d+)"/.exec(m[1]);
    const start = Number(t[1]) / 1000;
    const end = start + (d ? Number(d[1]) / 1000 : 2);
    const raw = m[2].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '');
    const body = decodeEntities(raw)
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    if (body) cues.push({ start, end, text: body });
  }
  return cues;
}

const NOISE = /^(?:\[[^\]]*\]|\([^)]*\)|♪+|[♪\s]+)$/;

/**
 * Nettoie les doublons « roulants » des sous-titres automatiques de YouTube : chaque repère reprend la ligne du repère
 * précédent puis ajoute la nouvelle. On ne garde que les lignes nouvelles ; un repère qui ne fait que prolonger le
 * précédent le remplace ; les repères de bruit ([Musique], ♪) disparaissent.
 */
export function dedupeRolling(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  let prevLines: string[] = [];
  const sorted = [...cues].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const cue of sorted) {
    const lines = cue.text.split('\n').map((l) => l.trim()).filter(Boolean);
    const fresh = lines.filter((l) => !prevLines.includes(l) && !NOISE.test(l));
    prevLines = lines;
    if (!fresh.length) continue;
    const text = fresh.join(' ');
    const last = out[out.length - 1];
    if (last && (text === last.text || last.text.endsWith(text))) {
      last.end = Math.max(last.end, cue.end);
      continue;
    }
    if (last && text.startsWith(last.text) && cue.start - last.start < 8) {
      last.text = text;
      last.end = Math.max(last.end, cue.end);
      continue;
    }
    out.push({ start: cue.start, end: Math.max(cue.end, cue.start), text });
  }
  return out;
}

/** Repères → paragraphes d'environ `windowSec` secondes (début = début du premier repère). */
export function buildParagraphs(cues: Cue[], windowSec = PARAGRAPH_SECONDS): Paragraph[] {
  const out: Paragraph[] = [];
  let cur: Paragraph | null = null;
  for (const c of cues) {
    const text = c.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (!cur || c.start - cur.start >= windowSec) {
      cur = { start: c.start, end: c.end, text };
      out.push(cur);
    } else {
      cur.text += ` ${text}`;
      cur.end = Math.max(cur.end, c.end);
    }
  }
  return out;
}

/** Quelle piste de sous-titres télécharger : manuelle d'abord (fr, en, langue d'origine), sinon automatique d'origine. */
export function chooseSubtitle(meta: Pick<VideoMeta, 'subtitles' | 'autoCaptions' | 'language'>): { lang: string; auto: boolean } | null {
  const pick = (keys: string[], prefs: (string | null)[]): string | null => {
    for (const p of prefs) {
      if (!p) continue;
      const hit = keys.find((k) => k === p) ?? keys.find((k) => k.toLowerCase().startsWith(`${p.toLowerCase()}-`));
      if (hit) return hit;
    }
    return null;
  };
  const manual = meta.subtitles.filter((k) => k !== 'live_chat');
  const m = pick(manual, ['fr', 'en', meta.language]) ?? manual[0] ?? null;
  if (m) return { lang: m, auto: false };
  // Automatiques : YouTube en propose des dizaines (traductions automatiques) ; la piste « -orig » est la parole d'origine.
  const auto = meta.autoCaptions.filter((k) => k !== 'live_chat');
  const orig = auto.find((k) => k.endsWith('-orig'));
  if (orig) return { lang: orig, auto: true };
  const a = pick(auto, [meta.language, 'fr', 'en']);
  return a ? { lang: a, auto: true } : null;
}

/** Fichier de sous-titres (vtt ou srv3) → paragraphes nettoyés. */
export function subtitlesToParagraphs(content: string, ext: string, auto: boolean): Paragraph[] {
  const cues = ext.toLowerCase() === 'srv3' || /^\s*<\?xml|^\s*<timedtext/i.test(content) ? parseSrv3(content) : parseVtt(content);
  // Les sous-titres manuels sont propres, mais le même nettoyage reste inoffensif (doublons exacts, bruit).
  return buildParagraphs(auto ? dedupeRolling(cues) : dedupeRolling(cues.map((c) => ({ ...c, text: c.text.replace(/\n/g, ' ') }))));
}

// ---------- Images clés ----------

/** Nombre maximal d'images clés : 6 pour une vidéo courte, jusqu'à 24 pour une longue. */
export function frameCap(durationSec: number): number {
  return Math.min(24, Math.max(6, 6 + Math.floor(Math.max(0, durationSec) / 60)));
}

/** Écart minimal entre deux images clés (secondes). */
export function frameMinGap(durationSec: number, cap: number): number {
  return Math.max(3, durationSec / (cap * 3));
}

/**
 * Choisit les images clés : changements de scène au-dessus du seuil, les plus marqués d'abord, en gardant un écart
 * minimal entre deux images (dédoublonnage) et au plus `cap` ; si trop peu de scènes (conférence, tête parlante), on
 * complète par des images régulièrement espacées.
 */
export function pickKeyframes(changes: SceneChange[], durationSec: number, cap = frameCap(durationSec), threshold = SCENE_THRESHOLD): PickedFrame[] {
  const dur = Math.max(0, durationSec);
  const minGap = frameMinGap(dur, cap);
  const picked: PickedFrame[] = [];
  const far = (t: number, gap: number) => picked.every((p) => Math.abs(p.time - t) >= gap);
  const candidates = changes.filter((c) => c.score >= threshold && c.time >= 0 && (dur === 0 || c.time <= dur)).sort((a, b) => b.score - a.score || a.time - b.time);
  for (const c of candidates) {
    if (picked.length >= cap) break;
    if (far(c.time, minGap)) picked.push({ time: c.time, score: c.score, kind: 'scene' });
  }
  const floor = Math.min(cap, Math.max(3, Math.ceil(cap / 3)));
  if (picked.length < floor && dur > 0) {
    // Grille régulière assez fine pour trouver de la place entre les images déjà prises.
    const slots = floor * 4;
    for (let i = 0; i < slots && picked.length < floor; i++) {
      const t = (dur * (i + 0.5)) / slots;
      if (far(t, minGap / 2)) picked.push({ time: t, score: 0, kind: 'regular' });
    }
  }
  return picked.sort((a, b) => a.time - b.time);
}

/** Sortie « metadata=print » de ffmpeg → changements de scène. */
export function parseSceneOutput(out: string): SceneChange[] {
  const res: SceneChange[] = [];
  let time: number | null = null;
  for (const line of out.split(/\r?\n/)) {
    const t = /pts_time:([\d.]+)/.exec(line);
    if (t) time = Number(t[1]);
    const s = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (s && time !== null) {
      res.push({ time, score: Number(s[1]) });
      time = null;
    }
  }
  return res;
}

/** Nom de fichier d'une image clé. */
export function frameFileName(index: number, time: number): string {
  return `images/f${String(index + 1).padStart(2, '0')}-t${String(Math.floor(time)).padStart(4, '0')}.jpg`;
}

// ---------- Choix des images ----------

/** Paragraphes en lignes « [m:ss] texte » (ce que lit le modèle). */
export function transcriptLines(paragraphs: Paragraph[]): string {
  return paragraphs.map((p) => `[${formatTime(p.start)}] ${p.text}`).join('\n');
}

/**
 * Images à extraire : d'abord celles où la voix parle d'un écran (« as you can see », « here », « this is »), de
 * statistiques, de réglages ou de chiffres (au plus 60 % du budget), puis les changements de scène les plus marqués, puis,
 * s'il en manque, des images régulières. Deux images restent toujours espacées d'au moins `frameMinGap`.
 */
export function pickFrames(changes: SceneChange[], paragraphs: Paragraph[], durationSec: number, cap = frameCap(durationSec), threshold = SCENE_THRESHOLD): PickedFrame[] {
  const dur = Math.max(0, durationSec);
  const gap = frameMinGap(dur, cap);
  const picked: PickedFrame[] = [];
  const far = (t: number) => picked.every((p) => Math.abs(p.time - t) >= gap);
  const cues = paragraphs
    .map((p) => {
      const { score, at } = screenCueScore(p.text);
      // L'écran apparaît un peu après les mots qui l'annoncent.
      const t = p.start + at * Math.max(1, p.end - p.start) + 2;
      return { score, time: dur > 0 ? Math.min(t, Math.max(0, dur - 1)) : t };
    })
    .filter((c) => c.score >= 3)
    .sort((a, b) => b.score - a.score || a.time - b.time);
  const cueMax = Math.ceil(cap * 0.6);
  for (const c of cues) {
    if (picked.length >= cueMax) break;
    if (far(c.time)) picked.push({ time: c.time, score: c.score, kind: 'cue' });
  }
  const scenes = pickKeyframes(changes, dur, cap, threshold).sort((a, b) => b.score - a.score || a.time - b.time);
  for (const s of scenes) {
    if (picked.length >= cap) break;
    if (far(s.time)) picked.push(s);
  }
  return picked.sort((a, b) => a.time - b.time);
}

/** Nombre maximal d'instants examinés par le balayage des écrans (une image toutes les 5 s au mieux). */
export const SWEEP_MAX_FRAMES = 120;
/** Nombre maximal d'images d'écran (tableaux de bord, réglages) ajoutées par le balayage. */
export const SWEEP_KEEP = 14;
/** Saturation moyenne (0 à 255) en dessous de laquelle une image est un écran grisé d'interface (jeu et décors sont colorés). */
export const SWEEP_MAX_SAT = 14;
/** Luminance moyenne minimale : écarte les images noires (transitions). */
export const SWEEP_MIN_LUMA = 20;

/** Pas du balayage (secondes) : 5 s au mieux, plus large sur une longue vidéo. */
export const sweepStep = (durationSec: number): number => Math.max(5, Math.max(0, durationSec) / SWEEP_MAX_FRAMES);

export interface SweepSample {
  time: number;
  /** Saturation moyenne (SATAVG de ffmpeg signalstats). */
  sat: number;
  /** Luminance moyenne (YAVG). */
  luma: number;
}

/** Sortie « metadata=print » de ffmpeg (signalstats) → un échantillon par image. */
export function parseSignalStats(stdout: string): SweepSample[] {
  const out: SweepSample[] = [];
  let cur: Partial<SweepSample> | null = null;
  const flush = () => {
    if (cur && cur.time !== undefined && cur.sat !== undefined && cur.luma !== undefined) out.push(cur as SweepSample);
  };
  for (const line of stdout.split(/\r?\n/)) {
    const t = /pts_time:([\d.]+)/.exec(line);
    if (t) {
      flush();
      cur = { time: Number(t[1]) };
      continue;
    }
    const k = /lavfi\.signalstats\.(SATAVG|YAVG)=([\d.]+)/.exec(line);
    if (k && cur) {
      if (k[1] === 'SATAVG') cur.sat = Number(k[2]);
      else cur.luma = Number(k[2]);
    }
  }
  flush();
  return out;
}

/**
 * Images d'écran à ajouter : les instants à l'écran grisé (interface web ou logiciel : tableau de bord, réglages, formulaire),
 * ni noirs ni déjà retenus, les mieux placés d'abord (la voix parle de stats ou de chiffres à ce moment), à `minGap` s au moins.
 */
export function pickScreens(samples: SweepSample[], paragraphs: Paragraph[], taken: number[] = [], max = SWEEP_KEEP, minGap = 6): PickedFrame[] {
  const cueAt = (t: number): number => {
    const p = paragraphs.find((x) => t >= x.start && t < Math.max(x.end, x.start + 1)) ?? paragraphs.filter((x) => x.start <= t).pop();
    return p ? screenCueScore(p.text).score : 0;
  };
  const ranked = samples
    .filter((x) => x.sat <= SWEEP_MAX_SAT && x.luma >= SWEEP_MIN_LUMA && taken.every((t) => Math.abs(t - x.time) >= 4))
    .map((x) => ({ time: x.time, score: cueAt(x.time) }))
    .sort((a, b) => b.score - a.score || a.time - b.time);
  const out: PickedFrame[] = [];
  for (const r of ranked) {
    if (out.length >= max) break;
    if (out.every((o) => Math.abs(o.time - r.time) >= minGap)) out.push({ time: r.time, score: r.score, kind: 'screen' });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** Cette description d'image contient-elle du texte recopié (et pas seulement « Texte : aucun ») ? */
export function hasScreenText(description: string | undefined): boolean {
  if (!description) return false;
  // Interface interne d'un jeu, personne, décor : pas une donnée utile (boutiques, scores, boutons du jeu).
  const type = /Type\s*:\s*([^\n]*)/i.exec(description)?.[1] ?? '';
  if (/^\s*(?:jeu|personne|personnage|scène|decor|décor|interface de jeu|interface du jeu|montage|image du jeu)\b/i.test(type)) return false;
  const m = /Texte\s*:\s*([\s\S]*)$/i.exec(description);
  const body = (m ? m[1] : description).replace(/[\s*_`>-]/g, '');
  return body.length >= 3 && !/^(?:aucun(?:e)?|néant|rien|none|n\/a)\W*$/i.test(body);
}

/** Texte lu sur les images, dans l'intervalle [from, to[ (secondes), pour la passe 1. */
export function screensIn(frames: FrameInfo[], from: number, to: number): ScreenText[] {
  return frames
    .filter((f) => f.time >= from && f.time < to && hasScreenText(f.description))
    .map((f) => ({ time: f.time, text: repairScreenText(f.description ?? '').slice(0, 1500) }));
}

/** Tous les écrans lus (texte corrigé des symboles monétaires inventés), dans l'ordre de la vidéo. */
export function allScreens(frames: FrameInfo[]): ScreenText[] {
  return frames.filter((f) => hasScreenText(f.description)).map((f) => ({ time: f.time, text: f.description ?? '' })).sort((a, b) => a.time - b.time);
}

/** Images à joindre à la fiche : celles qui tombent près des faits les plus importants, à écran lisible d'abord (6 au plus). */
export function pickFicheImages(frames: FrameInfo[], facts: Fact[], max = 6): FrameInfo[] {
  const scored = frames
    .map((f) => {
      const near = facts.filter((x) => Math.abs(x.sec - f.time) <= 20);
      const base = near.reduce((n, x) => n + x.importance, 0);
      return { f, score: base > 0 ? base + (hasScreenText(f.description) ? 6 : 0) : 0 };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.f.time - b.f.time)
    .slice(0, max)
    .map((x) => x.f);
  return scored.sort((a, b) => a.time - b.time);
}

/** Coupe un texte à `max` caractères, de préférence en fin de ligne ou de phrase. */
export function clipSummary(text: string, max = SUMMARY_MAX_CHARS): string {
  const pick = text.replace(/\[([^\]]+)\]\((?:https?:[^)]+)\)/g, '[$1]').trim();
  if (pick.length <= max) return pick;
  const cut = pick.slice(0, max);
  const end = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '));
  return `${(end > max * 0.5 ? cut.slice(0, end + 1) : cut).trim()} […]`;
}

// ---------- Rendu de la fiche ----------

export interface FicheData {
  meta: VideoMeta;
  demande?: string;
  transcript: TranscriptData;
  /** Markdown produit par le modèle (sans la ligne IMAGES). */
  body: string;
  images: FrameInfo[];
  warnings: string[];
  /** Images intégrées dans le texte (chemins relatifs) : faux pour un affichage où elles sont jointes à part. */
  embedImages?: boolean;
  date?: Date;
}

export function sourceLabel(t: TranscriptData): string {
  const lang = t.lang ? ` (${t.lang.replace(/-orig$/, '')})` : '';
  if (t.source === 'manual') return `sous-titres de la vidéo${lang}`;
  if (t.source === 'auto') return `sous-titres automatiques de YouTube${lang}`;
  return 'transcription locale Whisper';
}

/** Fiche Markdown : en-tête, réponse / résumé, images avec description, lien vers la transcription complète. */
export function renderFiche(d: FicheData): string {
  const { meta } = d;
  const lines: string[] = [`# ${meta.title}`, ''];
  lines.push(`- **Vidéo** : ${meta.local ? `fichier local « ${basename(meta.source)} »` : `[${meta.source}](${meta.source})`}`);
  if (meta.channel) lines.push(`- **Chaîne** : ${meta.channel}`);
  lines.push(`- **Durée** : ${formatTime(meta.duration)}`);
  if (d.demande) lines.push(`- **Demande** : ${d.demande}`);
  lines.push(`- **Texte** : ${sourceLabel(d.transcript)}`);
  lines.push(`- **Fiche créée le** : ${(d.date ?? new Date()).toISOString().slice(0, 16).replace('T', ' ')}`);
  for (const w of d.warnings) lines.push('', `> Attention : ${w}`);
  lines.push('', linkifyTimestamps(d.body.trim(), meta.source));
  if (d.images.length) {
    lines.push('', '## Images clés', '');
    for (const f of d.images) {
      const link = timeLink(meta.source, f.time);
      lines.push(`### ${link ? `[${formatTime(f.time)}](${link})` : formatTime(f.time)}`, '');
      if (d.embedImages !== false) lines.push(`![image à ${formatTime(f.time)}](${f.file})`, '');
      if (f.description) lines.push(repairScreenText(f.description).trim(), '');
    }
  }
  lines.push('', '---', `Transcription complète : [transcription.md](transcription.md)`, '');
  return lines.join('\n');
}

/** Transcription complète (fichier séparé, jamais envoyée en entier à Claude). */
export function renderTranscription(meta: VideoMeta, t: TranscriptData): string {
  const lines = [`# Transcription — ${meta.title}`, '', `Source : ${sourceLabel(t)} · durée ${formatTime(meta.duration)}`, ''];
  for (const p of t.paragraphs) {
    const link = timeLink(meta.source, p.start);
    lines.push(`**${link ? `[${formatTime(p.start)}](${link})` : `[${formatTime(p.start)}]`}** ${p.text}`, '');
  }
  return lines.join('\n');
}

/** Résumé court pour l'outil MCP : la première section (Réponse ou Résumé) du Markdown, tronquée proprement. */
export function extractSummary(md: string, maxChars = SUMMARY_MAX_CHARS): string {
  const sections = md.split(/^##\s+/m);
  let pick = '';
  for (const s of sections) {
    const nl = s.indexOf('\n');
    const head = (nl < 0 ? s : s.slice(0, nl)).trim().toLowerCase();
    if (/^(réponse|reponse|résumé|resume)/.test(head)) {
      pick = nl < 0 ? '' : s.slice(nl + 1).trim();
      break;
    }
  }
  if (!pick) pick = md.replace(/^#.*$/gm, '').trim();
  pick = pick.replace(/\[([^\]]+)\]\((?:https?:[^)]+)\)/g, '[$1]');
  if (pick.length <= maxChars) return pick;
  const cut = pick.slice(0, maxChars);
  const end = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '));
  return `${(end > maxChars * 0.5 ? cut.slice(0, end + 1) : cut).trim()} […]`;
}

/**
 * Texte renvoyé à Claude par l'outil MCP : court (résumé + chemins ABSOLUS), jamais la transcription ni les images.
 * Claude lit lui-même la fiche (Read) ou les images clés s'il en a besoin.
 */
export function formatToolResult(r: VideoResult): string {
  const lines: string[] = [`Vidéo : ${r.title}${r.channel ? ` (${r.channel})` : ''} — durée ${formatTime(r.duration)}${r.cached ? ' — fiche déjà en cache' : ''}`];
  if (r.demande) lines.push(`Demande : ${r.demande}`);
  for (const w of r.warnings) lines.push(`Attention : ${w}`);
  lines.push('', r.demande ? 'Réponse (résumé) :' : 'Résumé :', r.summary || '(vide)', '');
  lines.push(`Fiche complète (Markdown, à lire avec Read si besoin) : ${r.fichePath}`);
  lines.push(`Transcription complète horodatée (longue : à n'ouvrir que pour un passage précis) : ${r.transcriptionPath}`);
  if (r.images.length) {
    lines.push('', 'Images clés (chemins absolus, à ouvrir avec Read seulement si utile) :');
    for (const im of r.images) {
      const d = im.description.replace(/\s+/g, ' ').trim();
      lines.push(`- ${im.path} (${formatTime(im.time)})${d ? ` : ${d.length > 140 ? `${d.slice(0, 140)}…` : d}` : ''}`);
    }
  }
  return lines.join('\n');
}

/** Fiche affichée dans la discussion : les images (jointes à part au message) ne sont pas répétées dans le texte. */
export function formatChatFiche(r: VideoResult): string {
  const body = r.markdown.replace(/^!\[[^\]]*\]\([^)]*\)[ \t]*\r?\n?/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return `${body}\n\nFiche enregistrée : ${r.fichePath}\nTranscription complète : ${r.transcriptionPath}`;
}

// ---------- Cache ----------

/** Clé de cache d'une demande : insensible à la casse et aux espaces. */
export function questionKey(demande: string | undefined): string {
  const q = (demande ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return q ? createHash('sha1').update(q).digest('hex').slice(0, 10) : '';
}

/** Nom du fichier de fiche (relatif au dossier de la vidéo) pour une demande, un choix d'images et la section « Pour ton projet ». */
export function ficheName(demande: string | undefined, images: boolean, projet = false, synth = ''): string {
  const k = questionKey(demande);
  return `${k ? `fiche-${k}` : 'fiche'}${images ? '' : '-sans-images'}${projet ? '-projet' : ''}${synth ? `-${synth}` : ''}.md`;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function saveJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(data, null, 2));
}

// ---------- Erreurs yt-dlp en français ----------

export function mapYtdlpError(stderr: string): string {
  const s = stderr || '';
  const rules: [RegExp, string][] = [
    [/Private video/i, 'Cette vidéo est privée : elle n’est pas accessible sans connexion.'],
    [/members[- ]only|Join this channel/i, 'Cette vidéo est réservée aux membres de la chaîne.'],
    [/confirm your age|age[- ]restricted|inappropriate for some users/i, 'Cette vidéo est soumise à une limite d’âge : elle demande une connexion YouTube.'],
    [/Video unavailable|has been removed|no longer available|not available|account associated with this video has been terminated/i, 'Cette vidéo est indisponible (supprimée, bloquée dans ton pays ou retirée par son auteur).'],
    [/live event will begin|is upcoming|Premieres in/i, 'Cette vidéo n’a pas encore commencé (direct ou première programmée).'],
    [/This live stream recording is not available|is live|live stream/i, 'Les directs en cours ne sont pas pris en charge : attends la fin de la diffusion.'],
    [/Sign in to confirm you.re not a bot|HTTP Error 429|Too Many Requests/i, 'YouTube limite temporairement les requêtes depuis ce réseau : réessaie plus tard.'],
    [/Unsupported URL|is not a valid URL/i, 'Lien non pris en charge.'],
    [/Unable to download webpage|getaddrinfo|Temporary failure in name resolution|timed out|Network is unreachable|Connection (?:reset|refused)|SSL|certificate/i, 'Connexion à YouTube impossible : vérifie ta connexion Internet.'],
  ];
  for (const [re, msg] of rules) if (re.test(s)) return msg;
  const last = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^ERROR:/i.test(l))
    .pop();
  return `yt-dlp a échoué${last ? ` : ${last.replace(/^ERROR:\s*(?:\[[^\]]*\]\s*[\w-]*:\s*)?/i, '').slice(0, 200)}` : '.'}`;
}

// ---------- Exécution de processus ----------

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], o: { signal: AbortSignal; env: NodeJS.ProcessEnv; maxStdout?: number }): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    if (o.signal.aborted) return reject(new Error('Analyse annulée'));
    const child = spawn(cmd, args, { env: o.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...treeSpawnOptions() });
    let stdout = '';
    let stderr = '';
    const max = o.maxStdout ?? 64 * 1024 * 1024;
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < max) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-24000);
    });
    const onAbort = () => killProcessTree(child.pid);
    o.signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      o.signal.removeEventListener('abort', onAbort);
      reject(new Error(`Lancement impossible : ${err.message}`));
    });
    child.on('close', (code) => {
      o.signal.removeEventListener('abort', onAbort);
      if (o.signal.aborted) return reject(new Error('Analyse annulée'));
      resolveRun({ code, stdout, stderr });
    });
  });
}

// ---------- Ollama ----------

interface OllamaChat {
  model: string;
  system?: string;
  prompt: string;
  images?: string[];
  think?: boolean;
  /** Schéma JSON (sorties structurées d'Ollama). */
  format?: unknown;
  numCtx: number;
  numPredict: number;
  signal: AbortSignal;
  /** Délai maximal de la requête (ms). */
  timeoutMs: number;
  temperature?: number;
}

interface ChatReply {
  text: string;
  promptTokens: number;
  evalTokens: number;
  doneReason: string;
}

/** Erreur d'Ollama ; `memory` = le modèle n'a pas pu se charger faute de mémoire (on réessaie avec un contexte plus petit). */
class OllamaMemoryError extends Error {
  constructor(
    message: string,
    readonly memory: boolean,
  ) {
    super(message);
  }
}

interface LlmCall {
  stage: VideoProgress['stage'];
  /** Passe regroupée dans les statistiques (« passe 1 (faits) », « passe 2 (synthèse) », « images »). */
  pass: string;
  /** Texte court de la ligne de journal. */
  label: string;
  model: string;
  system?: string;
  prompt: string;
  images?: string[];
  think?: boolean;
  format?: unknown;
  numPredict: number;
  temperature?: number;
  timeoutMs: number;
  /** Contextes essayés, du plus grand au plus petit (CTX_LEVELS par défaut). */
  levels?: number[];
  /** Pas de ligne de journal pour cet appel (balayage de plusieurs dizaines d'images). */
  quiet?: boolean;
}

// ---------- Cache des faits ----------

export interface FactsFile {
  version: number;
  /** Modèle + texte de la vidéo : un autre modèle ou une autre transcription invalide les faits. */
  key: string;
  model: string;
  complete: boolean;
  /** Du texte lu sur les images a servi à extraire ces faits. */
  withScreens: boolean;
  chunks: { start: number; end: number; facts: Fact[]; partial?: boolean }[];
}

interface FicheSidecar {
  version?: number;
  summary: string;
  images: string[];
  warnings: string[];
  stats?: PassStat[];
}

export function factsKey(model: string, transcript: TranscriptData): string {
  const text = transcript.paragraphs.map((p) => `${Math.floor(p.start)}|${p.text}`).join('\n');
  return createHash('sha1').update(`${FACTS_VERSION}|${FRAMES_VERSION}|${model}|${text}`).digest('hex').slice(0, 16);
}

/** Faits du cache s'ils sont complets et valables pour ce modèle et cette transcription ; null sinon. */
export function loadFacts(path: string, model: string, transcript: TranscriptData, wantScreens: boolean): FactsFile | null {
  const f = readJson<FactsFile>(path);
  if (!f || f.version !== FACTS_VERSION || !f.complete || !Array.isArray(f.chunks)) return null;
  if (f.key !== factsKey(model, transcript)) return null;
  if (wantScreens && !f.withScreens) return null;
  return f;
}

const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();

// ---------- Analyse ----------

export class VideoAnalyzer {
  private locks = new Map<string, Promise<unknown>>();

  constructor(private host: VideoHost) {}

  /** Dossier d'une vidéo dans le cache. */
  dirFor(id: string): string {
    return join(this.host.dir, id);
  }

  /** Une seule analyse à la fois par vidéo (la deuxième attend la première et profite de son cache). */
  async analyze(raw: string, opts: AnalyzeOptions, signal: AbortSignal, onProgress: (p: VideoProgress) => void = () => undefined): Promise<VideoResult> {
    const input = parseVideoInput(raw);
    const prev = this.locks.get(input.id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.analyzeLocked(input, opts, signal, onProgress));
    this.locks.set(input.id, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(input.id) === next) this.locks.delete(input.id);
    }
  }

  private async analyzeLocked(input: VideoInput, opts: AnalyzeOptions, signal: AbortSignal, onProgress: (p: VideoProgress) => void): Promise<VideoResult> {
    const wantImages = opts.images !== false;
    const withProject = typeof opts.notes === 'function';
    const demande = (opts.demande ?? '').trim() || undefined;
    const dir = this.dirFor(input.id);
    mkdirSync(dir, { recursive: true });
    const warnings: string[] = [];
    const check = () => {
      if (signal.aborted) throw new Error('Analyse annulée');
    };

    // Fiche déjà faite pour cette demande (et dans ce format) : rien à recalculer.
    const useClaude = !!this.host.claudeSynthesis && (opts.synthClaude ?? this.host.synthesisClaude?.() ?? false);
    let ficheFile = ficheName(demande, wantImages, withProject, useClaude ? CLAUDE_SYNTH_CACHE_TAG : '');
    const side = readJson<FicheSidecar>(join(dir, `${ficheFile}.json`));
    const metaCached = readJson<VideoMeta>(join(dir, 'meta.json'));
    if (side && side.version === FICHE_VERSION && metaCached && existsSync(join(dir, ficheFile)) && existsSync(join(dir, 'transcription.md'))) {
      const frames = readJson<FramesData>(join(dir, 'frames.json'));
      const imgs = (side.images ?? []).map((f) => frames?.items.find((x) => x.file === f)).filter((x): x is FrameInfo => !!x && existsSync(join(dir, x.file)));
      return this.result(dir, metaCached, demande, ficheFile, readFileSync(join(dir, ficheFile), 'utf8'), side.summary, imgs, side.warnings ?? [], true, side.stats);
    }

    const tools = this.host.tools;
    if (!tools.ready()) throw new Error('Les outils vidéo (yt-dlp, ffmpeg) ne sont pas installés : installe « Analyse de vidéos » dans Réglages › Modules.');
    const ytdlp = tools.locate('yt-dlp').path!;
    const ffmpeg = tools.locate('ffmpeg').path!;
    const env = toolEnv(tools);
    const tmp = join(dir, 'tmp');
    const ctx: Ctx = { input, dir, tmp, ytdlp, ffmpeg, env, signal, onProgress, warnings, levels: new Map(), vramChecked: new Set(), usage: new Map(), ...(useClaude ? { claude: { run: this.host.claudeSynthesis!, failed: false } } : {}) };

    await this.checkOllama(signal);
    check();
    try {
      // 1. Métadonnées
      onProgress({ stage: 'preparation', message: 'Lecture des informations de la vidéo…' });
      const meta = metaCached ?? (await this.fetchMeta(ctx));
      saveJson(join(dir, 'meta.json'), meta);
      check();

      // 2. Texte
      let transcript = readJson<TranscriptData>(join(dir, 'transcript.json'));
      if (!transcript?.paragraphs?.length) {
        transcript = await this.getTranscript(ctx, meta);
        saveJson(join(dir, 'transcript.json'), transcript);
      } else onProgress({ stage: 'texte', message: 'Texte déjà en cache.' });
      writeFileAtomic(join(dir, 'transcription.md'), renderTranscription(meta, transcript));
      check();

      const writer = await this.host.writerModel();
      if (!writer) throw new Error('Aucun modèle de rédaction dans Ollama : installe-en un (Réglages › Modules › Modèle local de discussion).');
      const factsModel = opts.factsModel ?? writer;
      const synthModel = opts.synthesisModel ?? (await this.host.synthesisModel?.().catch(() => null)) ?? writer;
      const visionAvailable = wantImages && !!(await this.host.visionModel());

      // Faits déjà extraits pour cette vidéo : seule la passe 2 (la fiche) est refaite.
      const factsPath = join(dir, wantImages ? 'facts.json' : 'facts-sans-images.json');
      const cachedFacts = loadFacts(factsPath, factsModel, transcript, visionAvailable);

      // 3 et 4. Images clés (texte recopié depuis l'écran), nécessaires seulement pour extraire les faits
      let frames: FramesData = { items: [] };
      if (wantImages) {
        const cached = readJson<FramesData>(join(dir, 'frames.json'));
        if (cached?.version === FRAMES_VERSION && cached.items.length && cached.items.every((f) => existsSync(join(dir, f.file)))) {
          frames = cached;
          onProgress({ stage: 'images', message: 'Images clés déjà en cache.' });
        } else if (!cachedFacts) {
          try {
            frames = await this.getFrames(ctx, meta, transcript);
          } catch (err: any) {
            if (signal.aborted) throw err;
            warnings.push(`images clés indisponibles (${err?.message ?? err}) : la fiche est faite à partir du texte seul.`);
          }
          saveJson(join(dir, 'frames.json'), frames);
        }
        check();
        if (!cachedFacts && frames.items.length) frames = await this.describeFrames(ctx, meta, transcript, frames);
      }

      // Passe 1 : les faits
      let facts: Fact[];
      if (cachedFacts) {
        facts = cachedFacts.chunks.flatMap((c) => c.facts);
        onProgress({ stage: 'faits', message: `Faits déjà en cache : ${facts.length} faits.`, log: true });
      } else facts = await this.extractFacts(ctx, factsModel, meta, transcript, frames, factsPath);
      check();

      // Passe 2 : filtre, classement par étape, rédaction
      // Les écrans lus (symbole monétaire inventé retiré) et le texte de la vidéo sont la seule source des unités permises.
      const screens = wantImages ? allScreens(frames.items) : [];
      const corpus = [meta.title, meta.description, transcriptLines(transcript.paragraphs), ...screens.map((s) => repairScreenText(s.text))].join('\n');
      const selected = sanitizeFacts(selectFacts(facts), corpus);
      if (!selected.length) warnings.push('aucun fait d’importance suffisante n’a été relevé dans cette vidéo.');
      const rawParts = await this.synthesize(ctx, synthModel, meta, selected, demande, opts.think === true, opts.split === true);
      check();
      // Claude en échec : la fiche vient d'Ollama, elle ne prend pas la place de la fiche « Claude Haiku » en cache.
      if (ctx.claude?.failed) ficheFile = ficheName(demande, wantImages, withProject);
      const project = opts.notes ? await this.projectSection(ctx, synthModel, selected, demande, opts.notes) : undefined;
      check();

      // Vérification : un chiffre de la synthèse absent de la vidéo est probablement calculé (ou inventé) par le modèle.
      const known = [meta.title, meta.description, transcriptLines(transcript.paragraphs), ...frames.items.map((f) => f.description ?? ''), ...facts.map(factLine)];
      const odd = ungroundedNumbers([rawParts.answer, rawParts.summary, rawParts.actions, rawParts.prudence].filter(Boolean).join('\n'), known);
      if (odd.length) warnings.push(`chiffres de la synthèse introuvables dans la vidéo (calcul du modèle ?), à vérifier : ${odd.slice(0, 8).join(', ')}.`);

      // Garde-fous du code : comparaisons, unités inventées, actions à l'infinitif, doublons de prudence, puce « titre » calculée.
      const sources = [...transcript.paragraphs.map((p) => ({ from: p.start, to: p.end, text: p.text })), ...screens.map((s) => ({ from: s.time, to: s.time, text: repairScreenText(s.text) }))];
      const fin = finalizeParts(rawParts, { title: meta.title, facts: selected, corpus, sources });
      const parts = fin.parts;
      for (const n of fin.notes) onProgress({ stage: 'fiche', message: `Garde-fou : ${n}`, log: true });

      // 6. Fiche
      onProgress({ stage: 'fiche', message: 'Écriture de la fiche…' });
      const tables = parseScreenTables(screens);
      const sections: FicheSections = { ...parts, facts: selected, tables, ...(project ? { project } : {}) };
      const images = wantImages ? pickFicheImages(frames.items, selected) : [];
      const fiche = renderFiche({ meta, demande, transcript, body: assembleFiche(sections), images, warnings });
      const summary = clipSummary(toolSummary(sections));
      const stats = [...ctx.usage.values()];
      writeFileAtomic(join(dir, ficheFile), fiche);
      saveJson(join(dir, `${ficheFile}.json`), { version: FICHE_VERSION, summary, images: images.map((f) => f.file), warnings, stats } satisfies FicheSidecar);
      return this.result(dir, meta, demande, ficheFile, fiche, summary, images, warnings, false, stats);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  private result(dir: string, meta: VideoMeta, demande: string | undefined, ficheFile: string, markdown: string, summary: string, images: FrameInfo[], warnings: string[], cached: boolean, stats?: PassStat[]): VideoResult {
    return {
      id: meta.id,
      title: meta.title,
      channel: meta.channel,
      source: meta.source,
      duration: meta.duration,
      ...(demande ? { demande } : {}),
      ficheDir: dir,
      fichePath: join(dir, ficheFile),
      transcriptionPath: join(dir, 'transcription.md'),
      markdown,
      summary,
      images: images.map((f) => ({ path: join(dir, f.file), time: f.time, description: f.description ?? '' })),
      warnings,
      cached,
      ...(stats?.length ? { stats } : {}),
    };
  }

  // ---------- Ollama ----------

  private async checkOllama(signal: AbortSignal): Promise<void> {
    try {
      const res = await fetch(`${this.host.ollamaUrl().replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      if (signal.aborted) throw new Error('Analyse annulée');
      throw new Error('Ollama ne répond pas : lance-le (ou installe-le depuis l’assistant d’installation) puis réessaie.');
    }
  }

  /** Un appel à /api/chat d'Ollama, avec le contexte demandé et les compteurs de tokens renvoyés. */
  private async chat(o: OllamaChat, retried = false): Promise<ChatReply> {
    let res: Response;
    try {
      res = await fetch(`${this.host.ollamaUrl().replace(/\/+$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: o.model,
          stream: false,
          think: o.think ?? false,
          ...(o.format ? { format: o.format } : {}),
          messages: [...(o.system ? [{ role: 'system', content: o.system }] : []), { role: 'user', content: o.prompt, ...(o.images?.length ? { images: o.images } : {}) }],
          options: { num_ctx: o.numCtx, num_predict: o.numPredict, temperature: o.temperature ?? 0.3 },
        }),
        signal: AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs)]),
      });
    } catch (err: any) {
      if (o.signal.aborted) throw new Error('Analyse annulée');
      if (err?.name === 'TimeoutError') throw new Error(`Le modèle « ${o.model} » n’a pas répondu à temps (${Math.round(o.timeoutMs / 60000)} min).`);
      // Connexion coupée en cours d'appel (Ollama recharge un modèle, une autre application l'utilise) : un seul nouvel essai.
      if (!retried) {
        await new Promise((r) => setTimeout(r, 4000));
        return this.chat(o, true);
      }
      throw new Error('Ollama ne répond pas : lance-le puis réessaie.');
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (res.status === 404 || /not found/i.test(body)) throw new Error(`Le modèle « ${o.model} » n’est pas installé dans Ollama (Réglages › Modules).`);
      throw new OllamaMemoryError(`Ollama a répondu ${res.status}${body ? ` : ${body.slice(0, 200)}` : ''}`, res.status >= 500 && /memory|alloc|runner|terminated|cuda|vram|out of/i.test(body));
    }
    const json = (await res.json().catch(() => null)) as { message?: { content?: string }; error?: string; prompt_eval_count?: number; eval_count?: number; done_reason?: string } | null;
    if (json?.error) throw new OllamaMemoryError(`Ollama : ${json.error}`, /memory|alloc|runner|terminated|cuda|vram|out of/i.test(json.error));
    return { text: stripThink(json?.message?.content ?? ''), promptTokens: Number(json?.prompt_eval_count) || 0, evalTokens: Number(json?.eval_count) || 0, doneReason: json?.done_reason ?? '' };
  }

  /** Le modèle chargé tient-il entièrement dans la mémoire vidéo ? (/api/ps ; null si l'information manque). */
  private async vramState(model: string, signal: AbortSignal): Promise<{ full: boolean; sizeGB: number; vramGB: number; contextLength: number } | null> {
    try {
      const res = await fetch(`${this.host.ollamaUrl().replace(/\/+$/, '')}/api/ps`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (!res.ok) return null;
      const j = (await res.json()) as { models?: { name?: string; model?: string; size?: number; size_vram?: number; context_length?: number }[] };
      const m = (j.models ?? []).find((x) => x.name === model || x.model === model || (x.name ?? '').startsWith(`${model}:`));
      if (!m || !m.size) return null;
      const vram = m.size_vram ?? 0;
      return { full: vram >= m.size * 0.98, sizeGB: m.size / 1e9, vramGB: vram / 1e9, contextLength: m.context_length ?? 0 };
    } catch {
      return null;
    }
  }

  /**
   * Appel du modèle avec journal : contexte explicite (le plus grand qui tient dans la mémoire vidéo, avec repli à la
   * baisse), tokens du prompt et de la réponse relevés, troncature probable signalée (prompt ≥ contexte).
   */
  private async llm(ctx: Ctx, o: LlmCall): Promise<{ text: string; promptTokens: number; evalTokens: number; numCtx: number }> {
    const viaClaude = await claudeSynthesisCall(ctx, o);
    if (viaClaude) return viaClaude;
    const levels = o.levels ?? CTX_LEVELS;
    const note = (message: string) => ctx.onProgress({ stage: o.stage, message, log: true });
    for (;;) {
      if (ctx.signal.aborted) throw new Error('Analyse annulée');
      const level = Math.min(ctx.levels.get(o.model) ?? 0, levels.length - 1);
      const numCtx = levels[level];
      const t0 = Date.now();
      let r: ChatReply;
      try {
        r = await this.chat({ model: o.model, system: o.system, prompt: o.prompt, images: o.images, think: o.think, format: o.format, numCtx, numPredict: o.numPredict, temperature: o.temperature, signal: ctx.signal, timeoutMs: o.timeoutMs });
      } catch (err: any) {
        if (err instanceof OllamaMemoryError && err.memory && level < levels.length - 1) {
          ctx.levels.set(o.model, level + 1);
          note(`${o.model} : mémoire insuffisante avec un contexte de ${numCtx} tokens, nouvel essai avec ${levels[level + 1]}.`);
          continue;
        }
        throw err;
      }
      const ms = Date.now() - t0;
      const stat = ctx.usage.get(o.pass) ?? { pass: o.pass, model: o.model, calls: 0, promptTokens: 0, evalTokens: 0, ms: 0, numCtx, truncated: 0 };
      stat.calls += 1;
      stat.promptTokens += r.promptTokens;
      stat.evalTokens += r.evalTokens;
      stat.ms += ms;
      stat.numCtx = numCtx;
      ctx.usage.set(o.pass, stat);

      // Première utilisation de ce modèle avec ce contexte : tient-il dans la mémoire vidéo ?
      const vk = `${o.model}@${numCtx}`;
      if (!ctx.vramChecked.has(vk)) {
        ctx.vramChecked.add(vk);
        const v = await this.vramState(o.model, ctx.signal);
        if (v) {
          note(`${o.model} chargé : ${v.sizeGB.toFixed(1)} Go dont ${v.vramGB.toFixed(1)} Go en mémoire vidéo (${Math.round((v.vramGB / v.sizeGB) * 100)} %), contexte ${v.contextLength || numCtx}.`);
          if (!v.full && level < levels.length - 1) {
            ctx.levels.set(o.model, level + 1);
            note(`${o.model} ne tient pas entièrement en mémoire vidéo avec ${numCtx} tokens : contexte réduit à ${levels[level + 1]}.`);
            continue;
          }
        }
      }

      const trunc = r.promptTokens > 0 && r.promptTokens >= numCtx;
      const cut = r.doneReason === 'length';
      if (trunc) stat.truncated += 1;
      if (!o.quiet) note(`${o.label} · ${o.model} · prompt ${r.promptTokens}/${numCtx} tok · réponse ${r.evalTokens} tok · ${(ms / 1000).toFixed(1)} s${trunc ? ' · TRONCATURE PROBABLE du début du prompt' : ''}${cut ? ' · réponse coupée (limite de longueur)' : ''}`);
      if (trunc) ctx.warnings.push(`${o.label} : le prompt (${r.promptTokens} tokens) remplit tout le contexte (${numCtx}) : une partie a probablement été ignorée par le modèle.`);
      return { text: r.text, promptTokens: r.promptTokens, evalTokens: r.evalTokens, numCtx };
    }
  }

  /** Contexte actuellement retenu pour un modèle (tokens). */
  private numCtxFor(ctx: Ctx, model: string, levels: number[] = CTX_LEVELS): number {
    return levels[Math.min(ctx.levels.get(model) ?? 0, levels.length - 1)];
  }

  // ---------- 1. Métadonnées ----------

  private async fetchMeta(ctx: Ctx): Promise<VideoMeta> {
    const { input } = ctx;
    if (input.kind === 'file') {
      const r = await run(ctx.ffmpeg, ['-hide_banner', '-i', input.path], { signal: ctx.signal, env: ctx.env });
      const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(r.stderr);
      if (!d) throw new Error('Fichier illisible : ffmpeg n’a pas reconnu de vidéo ou d’audio.');
      const duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
      return { id: input.id, source: input.path, local: true, title: basename(input.path, extname(input.path)), channel: '', duration, description: '', chapters: [], subtitles: [], autoCaptions: [], language: null };
    }
    const r = await run(ctx.ytdlp, [...ytdlpBase(ctx), '--dump-single-json', '--skip-download', input.url], { signal: ctx.signal, env: ctx.env });
    if (r.code !== 0 || !r.stdout.trim()) throw new Error(mapYtdlpError(r.stderr));
    let j: any;
    try {
      j = JSON.parse(r.stdout);
    } catch {
      throw new Error('Réponse de yt-dlp illisible.');
    }
    if (j.is_live || j.live_status === 'is_live') throw new Error('Les directs en cours ne sont pas pris en charge : attends la fin de la diffusion.');
    const chapters = Array.isArray(j.chapters) ? j.chapters.filter((c: any) => typeof c?.start_time === 'number').map((c: any) => ({ start: c.start_time, title: String(c.title ?? '') })) : [];
    return {
      id: input.id,
      source: input.url,
      local: false,
      title: String(j.title ?? input.id),
      channel: String(j.channel ?? j.uploader ?? ''),
      duration: Number(j.duration) || 0,
      description: String(j.description ?? '').slice(0, 1500),
      chapters,
      subtitles: Object.keys(j.subtitles ?? {}),
      autoCaptions: Object.keys(j.automatic_captions ?? {}),
      language: typeof j.language === 'string' ? j.language : null,
    };
  }

  // ---------- 2. Texte ----------

  private async getTranscript(ctx: Ctx, meta: VideoMeta): Promise<TranscriptData> {
    const { input } = ctx;
    if (input.kind === 'youtube') {
      const choice = chooseSubtitle(meta);
      if (choice) {
        ctx.onProgress({ stage: 'texte', message: `Téléchargement des sous-titres ${choice.auto ? 'automatiques ' : ''}(${choice.lang.replace(/-orig$/, '')})…` });
        const paragraphs = await this.fetchSubtitles(ctx, choice);
        if (paragraphs.length) return { source: choice.auto ? 'auto' : 'manual', lang: choice.lang, paragraphs };
      }
    }
    return this.whisperTranscript(ctx, meta);
  }

  private async fetchSubtitles(ctx: Ctx, choice: { lang: string; auto: boolean }): Promise<Paragraph[]> {
    if (ctx.input.kind !== 'youtube') return [];
    mkdirSync(ctx.tmp, { recursive: true });
    const args = [...ytdlpBase(ctx), '--skip-download', choice.auto ? '--write-auto-subs' : '--write-subs', '--sub-langs', choice.lang, '--sub-format', 'vtt/srv3', '-o', join(ctx.tmp, 'sub.%(ext)s'), ctx.input.url];
    const r = await run(ctx.ytdlp, args, { signal: ctx.signal, env: ctx.env });
    const file = readdirSync(ctx.tmp).find((f) => /^sub\..*\.(vtt|srv3)$/.test(f));
    if (!file) {
      // Pas de fichier : erreur franche (vidéo privée…) ou simple absence (on passe alors à Whisper).
      if (r.code !== 0 && /Private video|unavailable|members|age|bot|429/i.test(r.stderr)) throw new Error(mapYtdlpError(r.stderr));
      return [];
    }
    return subtitlesToParagraphs(readFileSync(join(ctx.tmp, file), 'utf8'), extname(file).slice(1), choice.auto);
  }

  private async whisperTranscript(ctx: Ctx, meta: VideoMeta): Promise<TranscriptData> {
    if (!this.host.whisperReady()) {
      throw new Error('Cette vidéo n’a pas de sous-titres et la transcription locale (dictée Whisper) n’est pas installée : installe « Dictée vocale » dans Réglages › Modules, puis réessaie.');
    }
    if (meta.duration > MAX_WHISPER_SECONDS) {
      throw new Error(`Cette vidéo n’a pas de sous-titres et dure ${formatTime(meta.duration)} : la transcription locale est limitée à ${Math.round(MAX_WHISPER_SECONDS / 60)} min.`);
    }
    mkdirSync(ctx.tmp, { recursive: true });
    let audio: string;
    if (ctx.input.kind === 'youtube') {
      ctx.onProgress({ stage: 'texte', message: 'Pas de sous-titres : téléchargement de l’audio…' });
      const r = await run(ctx.ytdlp, [...ytdlpBase(ctx), '-f', 'ba[abr<=64]/worstaudio/ba', '-o', join(ctx.tmp, 'audio.%(ext)s'), ctx.input.url], { signal: ctx.signal, env: ctx.env });
      const f = readdirSync(ctx.tmp).find((x) => /^audio\.(?!pcm$)/.test(x));
      if (r.code !== 0 || !f) throw new Error(mapYtdlpError(r.stderr));
      audio = join(ctx.tmp, f);
    } else audio = ctx.input.path;
    const pcmPath = join(ctx.tmp, 'audio.pcm');
    ctx.onProgress({ stage: 'texte', message: 'Conversion de l’audio…' });
    const conv = await run(ctx.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-i', audio, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', pcmPath], { signal: ctx.signal, env: ctx.env });
    if (conv.code !== 0 || !existsSync(pcmPath)) throw new Error(/does not contain any stream|Stream map|matches no streams/i.test(conv.stderr) ? 'Ce fichier ne contient pas de piste audio à transcrire.' : 'Conversion de l’audio impossible (ffmpeg).');
    const size = statSync(pcmPath).size;
    const chunkBytes = WHISPER_CHUNK_SECONDS * 16000 * 2;
    const total = Math.max(1, Math.ceil(size / chunkBytes));
    const cues: Cue[] = [];
    const fd = openSync(pcmPath, 'r');
    try {
      for (let i = 0; i < total; i++) {
        if (ctx.signal.aborted) throw new Error('Analyse annulée');
        ctx.onProgress({ stage: 'texte', message: `Transcription locale (Whisper) : morceau ${i + 1} sur ${total}…`, done: i, total });
        const len = Math.min(chunkBytes, size - i * chunkBytes);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, i * chunkBytes);
        const segs = await this.host.transcribe(buf, ctx.signal);
        const off = i * WHISPER_CHUNK_SECONDS;
        for (const s of segs) {
          const text = String(s.text ?? '').replace(/\s+/g, ' ').trim();
          if (text) cues.push({ start: off + s.start, end: off + Math.max(s.end, s.start), text });
        }
      }
    } finally {
      closeSync(fd);
    }
    const paragraphs = buildParagraphs(cues);
    if (!paragraphs.length) throw new Error('La transcription n’a trouvé aucune parole dans cette vidéo.');
    return { source: 'whisper', lang: null, paragraphs };
  }

  // ---------- 3. Images clés ----------

  private async getFrames(ctx: Ctx, meta: VideoMeta, transcript: TranscriptData): Promise<FramesData> {
    const { input } = ctx;
    mkdirSync(ctx.tmp, { recursive: true });
    // Images d'une ancienne version (plus petites) : supprimées avant d'en extraire de nouvelles.
    rmSync(join(ctx.dir, 'images'), { recursive: true, force: true });
    mkdirSync(join(ctx.dir, 'images'), { recursive: true });
    let video: string;
    if (input.kind === 'youtube') {
      ctx.onProgress({ stage: 'images', message: `Téléchargement de la vidéo en définition réduite (${VIDEO_MAX_HEIGHT}p au plus)…` });
      const r = await run(ctx.ytdlp, [...ytdlpBase(ctx), '-f', `bv*[height<=${VIDEO_MAX_HEIGHT}]/b[height<=${VIDEO_MAX_HEIGHT}]/worst`, '-o', join(ctx.tmp, 'video.%(ext)s'), input.url], { signal: ctx.signal, env: ctx.env });
      const f = readdirSync(ctx.tmp).find((x) => /^video\./.test(x) && !/\.(part|ytdl)$/.test(x));
      if (r.code !== 0 || !f) throw new Error(mapYtdlpError(r.stderr));
      video = join(ctx.tmp, f);
    } else video = input.path;

    ctx.onProgress({ stage: 'images', message: 'Recherche des changements de scène…' });
    const scan = await run(ctx.ffmpeg, ['-hide_banner', '-nostats', '-nostdin', '-i', video, '-an', '-vf', `fps=2,scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',metadata=print:file=-`, '-f', 'null', '-'], { signal: ctx.signal, env: ctx.env });
    if (scan.code !== 0) throw new Error('ffmpeg n’a pas pu analyser la vidéo.');
    const duration = meta.duration || 0;
    const base = pickFrames(parseSceneOutput(scan.stdout), transcript.paragraphs, duration, frameCap(duration));
    const picks = [...base, ...(await this.sweepScreens(ctx, video, transcript, duration, base))].sort((x, y) => x.time - y.time);
    const items: FrameInfo[] = [];
    for (let i = 0; i < picks.length; i++) {
      if (ctx.signal.aborted) throw new Error('Analyse annulée');
      const p = picks[i];
      ctx.onProgress({ stage: 'images', message: `Extraction des images clés : ${i + 1} sur ${picks.length}…`, done: i, total: picks.length });
      const file = frameFileName(i, p.time);
      const out = join(ctx.dir, file);
      const r = await run(ctx.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-ss', String(p.time.toFixed(2)), '-i', video, '-frames:v', '1', '-vf', `scale='min(${FRAME_WIDTH},iw)':-2`, '-q:v', '3', out], { signal: ctx.signal, env: ctx.env });
      if (r.code === 0 && existsSync(out)) items.push({ file, time: p.time, kind: p.kind });
    }
    if (!items.length) throw new Error('aucune image n’a pu être extraite');
    return { version: FRAMES_VERSION, items };
  }

  /**
   * Balayage des écrans : les tableaux de bord et les réglages ne tombent pas toujours là où la voix les annonce.
   * ffmpeg mesure la saturation d'une image toutes les ~5 s : une interface web ou logiciel est grisée, un jeu est coloré.
   * Les écrans repérés sont ensuite lus en grand comme les autres images (aucun appel supplémentaire au modèle vision).
   */
  private async sweepScreens(ctx: Ctx, video: string, transcript: TranscriptData, duration: number, taken: PickedFrame[]): Promise<PickedFrame[]> {
    if (duration < 20) return [];
    ctx.onProgress({ stage: 'images', message: 'Recherche des écrans de statistiques et de réglages…' });
    const step = sweepStep(duration);
    const r = await run(ctx.ffmpeg, ['-hide_banner', '-nostats', '-nostdin', '-loglevel', 'error', '-i', video, '-an', '-vf', `fps=1/${step.toFixed(3)},scale=320:-2,signalstats,metadata=print:file=-`, '-f', 'null', '-'], { signal: ctx.signal, env: ctx.env });
    if (r.code !== 0) {
      ctx.warnings.push('le balayage des écrans a échoué (ffmpeg) : seules les images annoncées par la voix et les changements de scène sont lues.');
      return [];
    }
    const screens = pickScreens(parseSignalStats(r.stdout), transcript.paragraphs, taken.map((p) => p.time));
    ctx.onProgress({ stage: 'images', message: `Balayage : ${screens.length} image(s) d’écran retenue(s).`, log: true });
    return screens;
  }

  // ---------- 4. Texte lu sur les images ----------

  private async describeFrames(ctx: Ctx, meta: VideoMeta, transcript: TranscriptData, frames: FramesData): Promise<FramesData> {
    const todo = frames.items.filter((f) => !f.description);
    if (!todo.length) return frames;
    const model = await this.host.visionModel();
    if (!model) {
      ctx.warnings.push('aucun modèle vision n’est installé dans Ollama : les images clés sont jointes sans lecture du texte (Réglages › Modules › Reconnaissance d’images).');
      return frames;
    }
    for (let i = 0; i < todo.length; i++) {
      if (ctx.signal.aborted) throw new Error('Analyse annulée');
      const f = todo[i];
      ctx.onProgress({ stage: 'description', message: `Lecture du texte des images : ${i + 1} sur ${todo.length}…`, done: i, total: todo.length });
      const around = textAround(transcript.paragraphs, f.time, 30, 600);
      const prompt =
        `Image de la vidéo « ${meta.title} » à ${formatTime(f.time)}.\n` +
        (around ? `Ce qui se dit autour de ce moment : « ${around} »\n` : '') +
        `Ta tâche : RECOPIER le texte visible à l'écran, pas le décrire.\n` +
        `- Écris d'abord « Type : » et deux ou trois mots (ex. tableau de statistiques, réglages, jeu, personne, diapositive).\n` +
        `- Puis « Texte : » et recopie TEXTUELLEMENT tout ce qui est lisible : titres, noms d'indicateurs, valeurs, unités, pourcentages, montants, dates, légendes, boutons, y compris les valeurs de comparaison (flèches, +/- , moyennes).\n` +
        `- Si c'est un tableau ou une liste d'indicateurs, recopie-le EN ENTIER en tableau Markdown : toutes les colonnes et toutes les lignes, avec les en-têtes exacts affichés (sans les traduire ni en inventer), valeurs et unités comme à l'écran.\n` +
        `- N'ajoute JAMAIS un symbole monétaire ($, €) ni une unité qui n'est pas lisible : une icône de monnaie de jeu (pièce, gemme, Robux) n'est pas un « $ » ; recopie le nombre seul. Une valeur sans unité à l'écran reste sans unité.\n` +
        `- Un mot ou un chiffre illisible : écris « ? » à sa place, ne le devine pas.\n` +
        `- S'il n'y a aucun texte utile : « Texte : aucun ». Ne décris ni les personnes, ni les couleurs, ni le décor.`;
      let b64: string;
      try {
        b64 = readFileSync(join(ctx.dir, f.file)).toString('base64');
      } catch {
        continue;
      }
      try {
        const r = await this.llm(ctx, { stage: 'description', pass: 'images', label: `image ${i + 1}/${todo.length} (${formatTime(f.time)})`, model, prompt, images: [b64], numPredict: 1400, temperature: 0.1, timeoutMs: 5 * 60_000, levels: VISION_CTX_LEVELS });
        f.description = r.text
          .split(/\r?\n/)
          .map((l) => l.replace(/[ \t]+/g, ' ').trimEnd())
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
          .slice(0, 1800);
        frames.model = model;
        saveJson(join(ctx.dir, 'frames.json'), frames);
      } catch (err: any) {
        if (ctx.signal.aborted) throw err;
        // Modèle absent ou Ollama arrêté : erreur franche ; un simple échec isolé ne bloque pas la fiche.
        if (/n’est pas installé|ne répond pas/.test(String(err?.message))) throw err;
        ctx.warnings.push(`l’image à ${formatTime(f.time)} n’a pas pu être lue (${err?.message ?? err}).`);
      }
    }
    return frames;
  }

  // ---------- 5. Passe 1 : les faits ----------

  private async extractFacts(ctx: Ctx, model: string, meta: VideoMeta, transcript: TranscriptData, frames: FramesData, path: string): Promise<Fact[]> {
    const chunks = chunkForFacts(transcript.paragraphs, meta.chapters, meta.duration);
    const key = factsKey(model, transcript);
    const prev = readJson<FactsFile>(path);
    // Reprise d'une extraction interrompue : les morceaux déjà faits ne sont pas refaits.
    const resume = prev && prev.version === FACTS_VERSION && prev.key === key ? prev : null;
    const file: FactsFile = { version: FACTS_VERSION, key, model, complete: false, withScreens: frames.items.some((f) => hasScreenText(f.description)), chunks: [] };
    ctx.onProgress({ stage: 'faits', message: `Extraction des faits : ${chunks.length} partie(s) de 2 à 3 min${meta.chapters.length >= 2 ? ' (découpage par chapitres)' : ''}.`, log: true });
    for (let i = 0; i < chunks.length; i++) {
      if (ctx.signal.aborted) throw new Error('Analyse annulée');
      const c = chunks[i];
      const done = resume?.chunks.find((x) => x.start === c.start && x.end === c.end);
      if (done) {
        file.chunks.push(done);
        continue;
      }
      ctx.onProgress({ stage: 'faits', message: `Extraction des faits : partie ${i + 1} sur ${chunks.length} (${formatTime(c.start)}–${formatTime(c.end)})…`, done: i, total: chunks.length });
      const screens = screensIn(frames.items, c.start, c.end);
      const prompt = extractPrompt(meta, c, screens);
      const window = { start: c.start, end: c.end };
      const call = (temperature: number, format?: unknown) =>
        this.llm(ctx, { stage: 'faits', pass: 'passe 1 (faits)', label: `faits ${i + 1}/${chunks.length}`, model, system: EXTRACT_SYSTEM, prompt, format, numPredict: FACTS_PREDICT, temperature, timeoutMs: 10 * 60_000 });
      let r = await call(0.1, FACTS_SCHEMA);
      let parsed = parseFacts(r.text, window);
      const empty = /"faits"\s*:\s*\[\s*\]/.test(r.text);
      const talkChars = c.paragraphs.reduce((n, p) => n + p.text.length, 0);
      if (empty && talkChars >= 1200) {
        // Un long passage de parole n'est presque jamais sans fait : le modèle a répondu « rien » à tort, un nouvel essai plus libre.
        r = await call(0.5, FACTS_SCHEMA);
        parsed = parseFacts(r.text, window);
      } else if (!parsed.facts.length && !empty) {
        // Réponse vide ou illisible : un seul nouvel essai, sans schéma imposé.
        r = await call(0, undefined);
        parsed = parseFacts(r.text, window);
      }
      if (parsed.partial && parsed.facts.length) ctx.warnings.push(`faits ${formatTime(c.start)}–${formatTime(c.end)} : réponse du modèle incomplète, seuls les faits complets sont gardés.`);
      let facts = parsed.facts;
      // Deuxième extraction du même morceau : le modèle relit le texte avec le premier relevé sous les yeux et ne donne que ce qui manque
      // (conditions, fréquences, multiplicateurs, noms, sources). L'union des deux est gardée, sans doublon.
      if (talkChars >= MIN_CHARS_FOR_SECOND_EXTRACTION) {
        const r2 = await this.llm(ctx, { stage: 'faits', pass: 'passe 1b (compléments)', label: `compléments ${i + 1}/${chunks.length}`, model, system: EXTRACT_SYSTEM, prompt: extractPrompt(meta, c, screens, facts), format: FACTS_SCHEMA, numPredict: FACTS_PREDICT, temperature: 0.4, timeoutMs: 10 * 60_000 });
        const more = parseFacts(r2.text, window);
        const u = unionFacts(facts, more.facts);
        facts = u.facts;
        if (u.added) ctx.onProgress({ stage: 'faits', message: `compléments ${i + 1}/${chunks.length} : ${u.added} fait(s) de plus.`, log: true });
      }
      file.chunks.push({ start: c.start, end: c.end, facts, ...(parsed.partial ? { partial: true } : {}) });
      saveJson(path, file);
    }
    file.complete = true;
    saveJson(path, file);
    const facts = file.chunks.flatMap((c) => c.facts);
    ctx.onProgress({ stage: 'faits', message: `${facts.length} faits extraits (${facts.filter((f) => f.importance >= minImportanceOf(f.type)).length} retenus par le seuil d’importance).`, log: true });
    return facts;
  }

  // ---------- 6. Passe 2 : synthèse ----------

  private async synthesize(ctx: Ctx, model: string, meta: VideoMeta, facts: Fact[], demande: string | undefined, think: boolean, split = false): Promise<SynthesisParts> {
    const predict = think ? SYNTH_PREDICT_THINK : SYNTH_PREDICT;
    const budget = Math.max(3000, (this.numCtxFor(ctx, model) - 2500 - predict) * 3);
    const fit = fitFacts(facts, budget);
    if (fit.dropped) ctx.warnings.push(`${fit.dropped} faits de moindre importance n’ont pas été envoyés à la rédaction (contexte limité).`);
    const fallback = fallbackParts(fit.facts);
    if (!fit.facts.length) return fallback;
    ctx.onProgress({ stage: 'synthese', message: demande ? 'Rédaction de la réponse et de la fiche…' : 'Rédaction de la fiche…' });
    const titleClaim = !!titleClaimLine(meta.title, fit.facts);
    const call = async (part: SynthPart, ok: (p: SynthesisParts) => boolean): Promise<SynthesisParts> => {
      const prompt = synthesisPrompt({ meta, facts: fit.facts, demande, titleClaim }, part);
      let got: SynthesisParts = {};
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await this.llm(ctx, { stage: 'synthese', pass: 'passe 2 (synthèse)', label: `synthèse${part === 'all' ? '' : ` ${part}`}${attempt ? ' (2e essai)' : ''}${think ? ' avec réflexion' : ''}`, model, system: SYNTH_SYSTEM, prompt, think, numPredict: predict, temperature: attempt ? 0.1 : 0.3, timeoutMs: 20 * 60_000 });
        got = parseSynthesis(r.text);
        if (ok(got)) break;
      }
      return got;
    };
    let parts: SynthesisParts;
    if (split) {
      const a = await call('a', (p) => !!(p.actions && p.prudence));
      const b = await call('b', (p) => !!(p.summary && (!demande || p.answer)));
      parts = { ...b, actions: a.actions, prudence: a.prudence };
    } else parts = await call('all', (p) => !!(p.summary && p.actions && p.prudence && (!demande || p.answer)));
    const missing: string[] = [];
    if (!parts.summary) (parts.summary = fallback.summary), missing.push('En 5 lignes');
    if (!parts.actions) (parts.actions = fallback.actions), missing.push('Actions par étape');
    if (!parts.prudence) (parts.prudence = fallback.prudence), missing.push('Prudence');
    if (demande && !parts.answer) missing.push('Réponse à ta demande');
    if (missing.length) ctx.warnings.push(`le modèle n’a pas produit : ${missing.join(', ')} (remplacé par un extrait automatique des faits).`);
    return parts;
  }

  /** Section « Pour ton projet » : requêtes tirées des faits, recherche dans les notes, idées reliées aux notes citées. */
  private async projectSection(ctx: Ctx, model: string, facts: Fact[], demande: string | undefined, search: NotesSearch): Promise<string> {
    ctx.onProgress({ stage: 'synthese', message: 'Recherche dans tes notes…' });
    let queries: string[] = [];
    try {
      const r = await this.llm(ctx, { stage: 'synthese', pass: 'notes', label: 'requêtes pour les notes', model, prompt: notesQueriesPrompt(facts, demande), format: { type: 'array', items: { type: 'string' } }, numPredict: 400, temperature: 0.2, timeoutMs: 5 * 60_000 });
      queries = parseQueries(r.text);
    } catch (err: any) {
      if (ctx.signal.aborted) throw err;
    }
    if (queries.length < 2) queries = [...new Set([...queries, ...fallbackQueries(facts, demande)])].slice(0, 3);
    ctx.onProgress({ stage: 'synthese', message: `Requêtes dans les notes : ${queries.map((q) => `« ${q} »`).join(' ; ')}`, log: true });
    let hits: NoteHit[] = [];
    try {
      hits = mergeNoteHits([await search(queries)]);
    } catch (err: any) {
      if (ctx.signal.aborted) throw err;
      ctx.warnings.push(`la recherche dans tes notes a échoué (${err?.message ?? err}) : section « Pour ton projet » non produite.`);
      return NO_PROJECT_LINK;
    }
    ctx.onProgress({ stage: 'synthese', message: `${hits.length} extrait(s) de notes retrouvé(s).`, log: true });
    if (!hits.length) return NO_PROJECT_LINK;
    const r = await this.llm(ctx, { stage: 'synthese', pass: 'notes', label: 'pour ton projet', model, system: SYNTH_SYSTEM, prompt: projectPrompt(facts, hits, demande), numPredict: 1500, temperature: 0.3, timeoutMs: 10 * 60_000 });
    return groundProject(r.text, hits);
  }
}

// ---------- Utilitaires internes ----------

interface Ctx {
  input: VideoInput;
  dir: string;
  tmp: string;
  ytdlp: string;
  ffmpeg: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onProgress: (p: VideoProgress) => void;
  warnings: string[];
  /** Niveau de contexte retenu par modèle (index dans CTX_LEVELS). */
  levels: Map<string, number>;
  /** « modèle@contexte » dont la place en mémoire vidéo a déjà été vérifiée (/api/ps). */
  vramChecked: Set<string>;
  usage: Map<string, PassStat>;
  /** Passe 2 par Claude Haiku (option) : voir video-synth-claude.ts. */
  claude?: ClaudeSynthState;
}

/** Options communes de yt-dlp : sans configuration ni cache de l'utilisateur, avec le ffmpeg trouvé. */
function ytdlpBase(ctx: Ctx): string[] {
  return ['--ignore-config', '--no-cache-dir', '--no-playlist', '--no-warnings', '--no-colors', '--no-mtime', '--socket-timeout', '30', '--retries', '3', '--ffmpeg-location', ctx.ffmpeg];
}

/** Texte de la transcription autour d'un instant (± `radius` s), tronqué à `max` caractères. */
export function textAround(paragraphs: Paragraph[], time: number, radius: number, max: number): string {
  const txt = paragraphs
    .filter((p) => p.end >= time - radius && p.start <= time + radius)
    .map((p) => p.text)
    .join(' ');
  return txt.length > max ? `${txt.slice(0, max)}…` : txt;
}

/** Chemin d'une image par rapport au dossier de la fiche (séparateurs « / »). */
export function relFromFiche(ficheDir: string, abs: string): string {
  return relative(ficheDir, abs).split(/[\\/]/).join('/');
}

// ---------- Pont vers Whisper (exécuté par l'interface, comme le détourage) ----------

interface PendingTranscribe {
  resolve(segs: TranscribeSegment[]): void;
  reject(err: Error): void;
}

/** Délai maximal pour transcrire un morceau de WHISPER_CHUNK_SECONDS (processeur lent compris). */
export const TRANSCRIBE_TIMEOUT_MS = 20 * 60_000;

/**
 * Le hub envoie un morceau d'audio à l'interface (événement 'transcribeRequest') ; elle le transcrit avec le Whisper
 * de la dictée et répond par transcribeDone(id, segments). Même schéma que le détourage.
 */
export class WhisperBridge {
  private pending = new Map<string, PendingTranscribe>();
  private seq = 0;

  constructor(private send: (id: string, pcm: Uint8Array) => void) {}

  request(pcm: Buffer, signal: AbortSignal, timeoutMs = TRANSCRIBE_TIMEOUT_MS): Promise<TranscribeSegment[]> {
    if (signal.aborted) return Promise.reject(new Error('Analyse annulée'));
    const id = `tr-${Date.now().toString(36)}-${++this.seq}`;
    return new Promise<TranscribeSegment[]>((res, rej) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      // Annulation / délai : l'interface est prévenue (données vides) pour arrêter le moteur Whisper au lieu de le laisser
      // finir le morceau (plusieurs minutes sur un processeur) en retardant toutes les transcriptions suivantes.
      const cancelRemote = () => this.send(id, new Uint8Array(0));
      const timer = setTimeout(() => {
        finish();
        cancelRemote();
        rej(new Error('La transcription locale n’a pas répondu à temps (l’interface du hub est-elle ouverte ?).'));
      }, timeoutMs);
      const onAbort = () => {
        finish();
        cancelRemote();
        rej(new Error('Analyse annulée'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (s) => {
          finish();
          res(s);
        },
        reject: (e) => {
          finish();
          rej(e);
        },
      });
      this.send(id, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    });
  }

  /** Réponse de l'interface. */
  done(id: string, segments: TranscribeSegment[] | null, error?: string): void {
    const p = this.pending.get(String(id));
    if (!p) return;
    if (!segments || error) return p.reject(new Error(error || 'Transcription impossible'));
    const clean = (Array.isArray(segments) ? segments : [])
      .filter((s) => s && typeof s.text === 'string' && Number.isFinite(Number(s.start)))
      .map((s) => ({ start: Math.max(0, Number(s.start)), end: Number.isFinite(Number(s.end)) ? Number(s.end) : Number(s.start), text: s.text }));
    p.resolve(clean);
  }

  shutdown(): void {
    for (const p of [...this.pending.values()]) p.reject(new Error('Application fermée'));
  }
}
