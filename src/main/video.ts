// Module Vidéo : transforme un lien YouTube (ou un fichier vidéo local) en une FICHE Markdown légère, pour qu'une IA
// n'ingère jamais la vidéo entière. Tout est local et gratuit : yt-dlp, ffmpeg, Whisper (dictée du hub), Ollama.
//
// Pipeline (chaque étape est annulable) :
//  1. métadonnées (yt-dlp : titre, chaîne, durée, chapitres, description courte) ;
//  2. texte : sous-titres manuels, sinon automatiques (nettoyés des doublons « roulants »), sinon audio + Whisper ;
//  3. images clés : vidéo ≤ 480p, détection de changement de scène (ffmpeg), dédoublonnage, 6 à 24 vignettes ;
//  4. description des images par le modèle vision d'Ollama (agent « observateur »), avec la transcription autour ;
//  5. condensation par le modèle de rédaction d'Ollama (map-reduce si la transcription dépasse le contexte) ;
//  6. fiche Markdown rangée dans <données>/videos/<id>/ (cache : une nouvelle question ne relance que l'étape 5).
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

// ---------- Réglages du pipeline ----------

/** Plafond de la durée transcrite par Whisper (le worker de la dictée traite l'audio par morceaux, mais reste lent sur CPU). */
export const MAX_WHISPER_SECONDS = 60 * 60;
/** Durée audio envoyée à Whisper en une fois (octets : 16 kHz × 2 octets × 300 s ≈ 9,6 Mo). */
export const WHISPER_CHUNK_SECONDS = 300;
/** Seuil de détection de changement de scène (ffmpeg, 0 à 1). */
export const SCENE_THRESHOLD = 0.3;
/** Contexte demandé à Ollama pour la condensation (tokens). */
export const CONDENSE_CTX = 16384;
/** Taille maximale (caractères) de la transcription + descriptions envoyées en UNE fois au rédacteur ; au-delà : map-reduce. */
export const DIRECT_MAX_CHARS = 24000;
/** Taille maximale d'un morceau de la phase « map » (caractères). */
export const CHUNK_MAX_CHARS = 16000;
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
  kind: 'scene' | 'regular';
}

export interface FrameInfo {
  /** Chemin relatif au dossier de la vidéo (ex. images/f01-t0125.jpg). */
  file: string;
  time: number;
  kind: 'scene' | 'regular';
  description?: string;
}

export interface FramesData {
  items: FrameInfo[];
  /** Modèle vision ayant décrit les images (absent tant qu'aucune description n'existe). */
  model?: string;
}

export type VideoInput = { kind: 'youtube'; id: string; url: string } | { kind: 'file'; id: string; path: string };

export interface VideoProgress {
  stage: 'preparation' | 'texte' | 'images' | 'description' | 'condensation' | 'fiche';
  message: string;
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
  /** La transcription locale (Whisper de la dictée) est-elle installée ? */
  whisperReady(): boolean;
  /** Transcrit un morceau d'audio PCM 16 bits, 16 kHz, mono (segments horodatés depuis 0). */
  transcribe(pcm: Buffer, signal: AbortSignal): Promise<TranscribeSegment[]>;
}

export interface AnalyzeOptions {
  /** Demande de l'utilisateur (sinon : résumé structuré). */
  demande?: string;
  /** Extraire et décrire des images clés (vrai par défaut). */
  images?: boolean;
}

// ---------- Validation du lien ou du chemin ----------

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

/** Identifiant d'une vidéo YouTube d'après son adresse (null si ce n'en est pas une). */
export function youtubeId(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  let id: string | null = null;
  if (host === 'youtu.be') {
    id = u.pathname.split('/').filter(Boolean)[0] ?? null;
  } else if (YT_HOSTS.has(host)) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = u.searchParams.get('v');
    else if (['shorts', 'live', 'embed', 'v'].includes(parts[0])) id = parts[1] ?? null;
  }
  return id && YT_ID.test(id) ? id : null;
}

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

/** « /video <lien ou "chemin"> [demande] » → entrée + demande ; null si ce n'est pas la commande. */
export function parseVideoCommand(text: string): { input: string; demande: string } | null {
  const m = /^\/video(?:\s+([\s\S]*))?$/i.exec(String(text ?? '').trim());
  if (!m) return null;
  const rest = (m[1] ?? '').trim();
  if (!rest) return { input: '', demande: '' };
  const q = /^(["'])(.+?)\1\s*([\s\S]*)$/.exec(rest);
  if (q) return { input: q[2], demande: q[3].trim() };
  const sp = rest.search(/\s/);
  if (sp < 0) return { input: rest, demande: '' };
  return { input: rest.slice(0, sp), demande: rest.slice(sp + 1).trim() };
}

// ---------- Horodatages et liens ----------

/** 125 → « 2:05 » ; 3725 → « 1:02:05 ». */
export function formatTime(sec: number): string {
  const t = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** « 1:02:05 » / « 2:05 » / « 45 » → secondes (NaN si invalide). */
export function parseTimestamp(s: string): number {
  const parts = s.trim().split(':');
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+(?:\.\d+)?$/.test(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

/** Lien YouTube qui ouvre la vidéo à cet instant (&t=…s) ; chaîne vide pour un fichier local. */
export function timeLink(source: string, sec: number): string {
  const id = youtubeId(source);
  if (!id) return '';
  return `https://www.youtube.com/watch?v=${id}&t=${Math.max(0, Math.floor(sec))}s`;
}

const TS = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{2}`;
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

// ---------- Découpage map-reduce ----------

/** Paragraphes en lignes « [m:ss] texte » (ce que lit le modèle). */
export function transcriptLines(paragraphs: Paragraph[]): string {
  return paragraphs.map((p) => `[${formatTime(p.start)}] ${p.text}`).join('\n');
}

export interface Chunk {
  start: number;
  end: number;
  text: string;
}

/** Découpe la transcription en morceaux de `maxChars` caractères au plus (un paragraphe trop long est coupé). */
export function splitForMapReduce(paragraphs: Paragraph[], maxChars = CHUNK_MAX_CHARS): Chunk[] {
  const chunks: Chunk[] = [];
  let cur: Chunk | null = null;
  const push = (p: Paragraph, line: string) => {
    if (cur && cur.text.length + line.length + 1 <= maxChars) {
      cur.text += `\n${line}`;
      cur.end = Math.max(cur.end, p.end);
    } else {
      cur = { start: p.start, end: p.end, text: line };
      chunks.push(cur);
    }
  };
  for (const p of paragraphs) {
    const line = `[${formatTime(p.start)}] ${p.text}`;
    if (line.length <= maxChars) {
      push(p, line);
      continue;
    }
    // Paragraphe énorme (sous-titres sans ponctuation) : coupé en tranches, chacune avec son horodatage proportionnel.
    const span = Math.max(1, p.end - p.start);
    const n = Math.ceil(p.text.length / (maxChars - 20));
    for (let i = 0; i < n; i++) {
      const piece = p.text.slice(i * (maxChars - 20), (i + 1) * (maxChars - 20));
      const t = p.start + (span * i) / n;
      push({ start: t, end: p.start + (span * (i + 1)) / n, text: piece }, `[${formatTime(t)}] ${piece}`);
    }
  }
  return chunks;
}

/** Regroupe des notes partielles en lots de `maxChars` caractères au plus (étage intermédiaire du « reduce »). */
export function groupNotes(notes: string[], maxChars = CHUNK_MAX_CHARS): string[] {
  const out: string[] = [];
  let cur = '';
  for (const n of notes) {
    if (cur && cur.length + n.length + 2 > maxChars) {
      out.push(cur);
      cur = n;
    } else cur = cur ? `${cur}\n\n${n}` : n;
  }
  if (cur) out.push(cur);
  return out;
}

// ---------- Choix des images utiles et rendu de la fiche ----------

/** Extrait la ligne « IMAGES: 1, 3 » de la réponse du modèle : Markdown sans cette ligne + numéros (base 1) ; null si absente. */
export function extractImageChoice(md: string): { md: string; picks: number[] | null } {
  let picks: number[] | null = null;
  const body = md
    .split(/\r?\n/)
    .filter((l) => {
      const m = /^\s*\**IMAGES?\s*:\**\s*(.*)$/i.exec(l);
      if (!m) return true;
      picks = /aucune|^\s*$/i.test(m[1]) ? [] : (m[1].match(/\d+/g) ?? []).map(Number);
      return false;
    })
    .join('\n')
    .trim();
  return { md: body, picks };
}

/** Images à joindre : celles choisies par le modèle ; à défaut, celles proches d'un horodatage cité (ou réparties sans demande). */
export function selectImages(frames: FrameInfo[], picks: number[] | null, md: string, hasDemande: boolean): FrameInfo[] {
  if (picks) {
    const chosen = [...new Set(picks)].filter((n) => n >= 1 && n <= frames.length).map((n) => frames[n - 1]);
    if (chosen.length || !hasDemande) return chosen.sort((a, b) => a.time - b.time);
  }
  if (hasDemande) {
    const cited = [...md.matchAll(new RegExp(String.raw`\[(${TS})`, 'g'))].map((m) => parseTimestamp(m[1])).filter(Number.isFinite);
    const near = frames.filter((f) => cited.some((t) => Math.abs(f.time - t) <= 20));
    return near.slice(0, 6);
  }
  const step = Math.max(1, Math.ceil(frames.length / 6));
  return frames.filter((_, i) => i % step === 0).slice(0, 6);
}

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
      if (f.description) lines.push(f.description.trim(), '');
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

/** Nom du fichier de fiche (relatif au dossier de la vidéo) pour une demande et un choix d'images. */
export function ficheName(demande: string | undefined, images: boolean): string {
  const k = questionKey(demande);
  return `${k ? `fiche-${k}` : 'fiche'}${images ? '' : '-sans-images'}.md`;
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
  prompt: string;
  images?: string[];
  numCtx: number;
  signal: AbortSignal;
  /** Délai maximal de la requête (ms). */
  timeoutMs: number;
  temperature?: number;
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
    const demande = (opts.demande ?? '').trim() || undefined;
    const dir = this.dirFor(input.id);
    mkdirSync(dir, { recursive: true });
    const warnings: string[] = [];
    const check = () => {
      if (signal.aborted) throw new Error('Analyse annulée');
    };

    // Fiche déjà faite pour cette demande : rien à recalculer.
    const ficheFile = ficheName(demande, wantImages);
    const side = readJson<{ summary: string; images: string[]; warnings: string[]; markdown?: string }>(join(dir, `${ficheFile}.json`));
    const metaCached = readJson<VideoMeta>(join(dir, 'meta.json'));
    if (side && metaCached && existsSync(join(dir, ficheFile)) && existsSync(join(dir, 'transcription.md'))) {
      const frames = readJson<FramesData>(join(dir, 'frames.json'));
      const imgs = (side.images ?? []).map((f) => frames?.items.find((x) => x.file === f)).filter((x): x is FrameInfo => !!x && existsSync(join(dir, x.file)));
      return this.result(dir, metaCached, demande, ficheFile, readFileSync(join(dir, ficheFile), 'utf8'), side.summary, imgs, side.warnings ?? [], true);
    }

    const tools = this.host.tools;
    if (!tools.ready()) throw new Error('Les outils vidéo (yt-dlp, ffmpeg) ne sont pas installés : installe « Analyse de vidéos » dans Réglages › Modules.');
    const ytdlp = tools.locate('yt-dlp').path!;
    const ffmpeg = tools.locate('ffmpeg').path!;
    const env = toolEnv(tools);
    const tmp = join(dir, 'tmp');
    const ctx: Ctx = { input, dir, tmp, ytdlp, ffmpeg, env, signal, onProgress, warnings };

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

      // 3 et 4. Images clés, puis leur description
      let frames: FramesData = { items: [] };
      if (wantImages) {
        const cached = readJson<FramesData>(join(dir, 'frames.json'));
        if (cached?.items.length && cached.items.every((f) => existsSync(join(dir, f.file)))) {
          frames = cached;
          onProgress({ stage: 'images', message: 'Images clés déjà en cache.' });
        } else {
          try {
            frames = await this.getFrames(ctx, meta);
          } catch (err: any) {
            if (signal.aborted) throw err;
            warnings.push(`images clés indisponibles (${err?.message ?? err}) : la fiche est faite à partir du texte seul.`);
          }
          saveJson(join(dir, 'frames.json'), frames);
        }
        check();
        frames = await this.describeFrames(ctx, meta, transcript, frames);
      }

      // 5. Condensation
      const model = await this.host.writerModel();
      if (!model) throw new Error('Aucun modèle de rédaction dans Ollama : installe-en un (Réglages › Modules › Modèle local de discussion).');
      const raw = await this.condense(ctx, model, meta, transcript, frames, demande);
      const { md, picks } = extractImageChoice(raw);
      const images = wantImages ? selectImages(frames.items, picks, md, !!demande) : [];

      // 6. Fiche
      onProgress({ stage: 'fiche', message: 'Écriture de la fiche…' });
      const fiche = renderFiche({ meta, demande, transcript, body: md, images, warnings });
      const summary = extractSummary(md);
      writeFileAtomic(join(dir, ficheFile), fiche);
      saveJson(join(dir, `${ficheFile}.json`), { summary, images: images.map((f) => f.file), warnings });
      return this.result(dir, meta, demande, ficheFile, fiche, summary, images, warnings, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  private result(dir: string, meta: VideoMeta, demande: string | undefined, ficheFile: string, markdown: string, summary: string, images: FrameInfo[], warnings: string[], cached: boolean): VideoResult {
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

  private async chat(o: OllamaChat): Promise<string> {
    let res: Response;
    try {
      res = await fetch(`${this.host.ollamaUrl().replace(/\/+$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: o.model,
          stream: false,
          think: false,
          messages: [{ role: 'user', content: o.prompt, ...(o.images?.length ? { images: o.images } : {}) }],
          options: { num_ctx: o.numCtx, temperature: o.temperature ?? 0.3 },
        }),
        signal: AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs)]),
      });
    } catch (err: any) {
      if (o.signal.aborted) throw new Error('Analyse annulée');
      if (err?.name === 'TimeoutError') throw new Error(`Le modèle « ${o.model} » n’a pas répondu à temps (${Math.round(o.timeoutMs / 60000)} min).`);
      throw new Error('Ollama ne répond pas : lance-le puis réessaie.');
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (res.status === 404 || /not found/i.test(body)) throw new Error(`Le modèle « ${o.model} » n’est pas installé dans Ollama (Réglages › Modules).`);
      throw new Error(`Ollama a répondu ${res.status}${body ? ` : ${body.slice(0, 200)}` : ''}`);
    }
    const json = (await res.json().catch(() => null)) as { message?: { content?: string }; error?: string } | null;
    if (json?.error) throw new Error(`Ollama : ${json.error}`);
    return stripThink(json?.message?.content ?? '');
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

  private async getFrames(ctx: Ctx, meta: VideoMeta): Promise<FramesData> {
    const { input } = ctx;
    mkdirSync(ctx.tmp, { recursive: true });
    mkdirSync(join(ctx.dir, 'images'), { recursive: true });
    let video: string;
    if (input.kind === 'youtube') {
      ctx.onProgress({ stage: 'images', message: 'Téléchargement de la vidéo en basse définition (480p)…' });
      const r = await run(ctx.ytdlp, [...ytdlpBase(ctx), '-f', 'bv*[height<=480]/b[height<=480]/worst', '-o', join(ctx.tmp, 'video.%(ext)s'), input.url], { signal: ctx.signal, env: ctx.env });
      const f = readdirSync(ctx.tmp).find((x) => /^video\./.test(x) && !/\.(part|ytdl)$/.test(x));
      if (r.code !== 0 || !f) throw new Error(mapYtdlpError(r.stderr));
      video = join(ctx.tmp, f);
    } else video = input.path;

    ctx.onProgress({ stage: 'images', message: 'Recherche des changements de scène…' });
    const scan = await run(ctx.ffmpeg, ['-hide_banner', '-nostats', '-nostdin', '-i', video, '-an', '-vf', `fps=2,scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',metadata=print:file=-`, '-f', 'null', '-'], { signal: ctx.signal, env: ctx.env });
    if (scan.code !== 0) throw new Error('ffmpeg n’a pas pu analyser la vidéo.');
    const duration = meta.duration || 0;
    const picks = pickKeyframes(parseSceneOutput(scan.stdout), duration, frameCap(duration));
    const items: FrameInfo[] = [];
    for (let i = 0; i < picks.length; i++) {
      if (ctx.signal.aborted) throw new Error('Analyse annulée');
      const p = picks[i];
      ctx.onProgress({ stage: 'images', message: `Extraction des images clés : ${i + 1} sur ${picks.length}…`, done: i, total: picks.length });
      const file = frameFileName(i, p.time);
      const out = join(ctx.dir, file);
      const r = await run(ctx.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-ss', String(p.time.toFixed(2)), '-i', video, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-q:v', '4', out], { signal: ctx.signal, env: ctx.env });
      if (r.code === 0 && existsSync(out)) items.push({ file, time: p.time, kind: p.kind });
    }
    if (!items.length) throw new Error('aucune image n’a pu être extraite');
    return { items };
  }

  // ---------- 4. Description des images ----------

  private async describeFrames(ctx: Ctx, meta: VideoMeta, transcript: TranscriptData, frames: FramesData): Promise<FramesData> {
    const todo = frames.items.filter((f) => !f.description);
    if (!todo.length) return frames;
    const model = await this.host.visionModel();
    if (!model) {
      ctx.warnings.push('aucun modèle vision n’est installé dans Ollama : les images clés sont jointes sans description (Réglages › Modules › Reconnaissance d’images).');
      return frames;
    }
    for (let i = 0; i < todo.length; i++) {
      if (ctx.signal.aborted) throw new Error('Analyse annulée');
      const f = todo[i];
      ctx.onProgress({ stage: 'description', message: `Description des images : ${i + 1} sur ${todo.length}…`, done: i, total: todo.length });
      const around = textAround(transcript.paragraphs, f.time, 45, 700);
      const prompt =
        `Tu regardes une image clé de la vidéo « ${meta.title} » à ${formatTime(f.time)}.\n` +
        (around ? `Ce qui se dit autour de ce moment : « ${around} »\n` : '') +
        `Décris ce que montre l'image en une ou deux phrases (personnes, schéma, diapositive, code, interface, objet…). ` +
        `Si du texte est lisible à l'écran, recopie-le fidèlement après « Texte : » ; sinon écris « Texte : aucun ». ` +
        `Réponds en français, sans préambule, sans rien inventer.`;
      let b64: string;
      try {
        b64 = readFileSync(join(ctx.dir, f.file)).toString('base64');
      } catch {
        continue;
      }
      try {
        const text = await this.chat({ model, prompt, images: [b64], numCtx: 4096, signal: ctx.signal, timeoutMs: 5 * 60_000, temperature: 0.2 });
        f.description = text.replace(/\s+/g, ' ').slice(0, 700);
        frames.model = model;
        saveJson(join(ctx.dir, 'frames.json'), frames);
      } catch (err: any) {
        if (ctx.signal.aborted) throw err;
        // Modèle absent ou Ollama arrêté : erreur franche ; un simple échec isolé ne bloque pas la fiche.
        if (/n’est pas installé|ne répond pas/.test(String(err?.message))) throw err;
        ctx.warnings.push(`l’image à ${formatTime(f.time)} n’a pas pu être décrite (${err?.message ?? err}).`);
      }
    }
    return frames;
  }

  // ---------- 5. Condensation ----------

  private framesBlock(frames: FrameInfo[], from?: number, to?: number): string {
    const lines: string[] = [];
    frames.forEach((f, i) => {
      if (from !== undefined && to !== undefined && (f.time < from || f.time > to)) return;
      if (f.description) lines.push(`Image ${i + 1} [${formatTime(f.time)}] : ${f.description}`);
    });
    return lines.join('\n');
  }

  private async condense(ctx: Ctx, model: string, meta: VideoMeta, transcript: TranscriptData, frames: FramesData, demande: string | undefined): Promise<string> {
    const text = transcriptLines(transcript.paragraphs);
    const imgs = this.framesBlock(frames.items);
    const hasImgs = frames.items.length > 0;
    const chapters = meta.chapters.length ? `Chapitres annoncés par l'auteur :\n${meta.chapters.map((c) => `[${formatTime(c.start)}] ${c.title}`).join('\n')}\n\n` : '';
    const head = `Vidéo : « ${meta.title} »${meta.channel ? ` (${meta.channel})` : ''}, durée ${formatTime(meta.duration)}.\n`;
    const call = (prompt: string) => this.chat({ model, prompt, numCtx: CONDENSE_CTX, signal: ctx.signal, timeoutMs: 15 * 60_000, temperature: 0.3 });

    let material: string;
    if (text.length + imgs.length <= DIRECT_MAX_CHARS) {
      ctx.onProgress({ stage: 'condensation', message: demande ? 'Recherche des passages pertinents…' : 'Rédaction du résumé…' });
      material = `${chapters}Transcription horodatée :\n${text}${imgs ? `\n\nDescription des images clés :\n${imgs}` : ''}`;
    } else {
      // Map-reduce : notes par morceau, puis regroupement jusqu'à ce que tout tienne dans le contexte.
      const chunks = splitForMapReduce(transcript.paragraphs);
      const notes: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        if (ctx.signal.aborted) throw new Error('Analyse annulée');
        ctx.onProgress({ stage: 'condensation', message: `Lecture de la transcription : partie ${i + 1} sur ${chunks.length}…`, done: i, total: chunks.length });
        const c = chunks[i];
        const chunkImgs = this.framesBlock(frames.items, c.start, c.end);
        const task = demande
          ? `Demande de l'utilisateur : « ${demande} »\nExtrais de cette partie UNIQUEMENT les passages utiles pour cette demande : chacun avec son horodatage [m:ss] et une phrase ou une citation exacte. S'il n'y en a aucun, réponds exactement « RIEN ».`
          : `Résume cette partie en 4 à 8 puces, chacune avec son horodatage [m:ss] tiré de la transcription ; garde les citations marquantes entre guillemets.`;
        const out = await call(`${head}Voici la partie ${i + 1}/${chunks.length} de la transcription (de ${formatTime(c.start)} à ${formatTime(c.end)}).\n${task}\nN'invente rien.\n\n${c.text}${chunkImgs ? `\n\nImages de cette partie :\n${chunkImgs}` : ''}`);
        if (out && !/^\W*RIEN\W*$/i.test(out)) notes.push(`### Partie ${formatTime(c.start)}–${formatTime(c.end)}\n${out}`);
      }
      let level = notes;
      while (level.join('\n\n').length > DIRECT_MAX_CHARS && level.length > 1) {
        const groups = groupNotes(level);
        if (groups.length >= level.length) break;
        const merged: string[] = [];
        for (let i = 0; i < groups.length; i++) {
          if (ctx.signal.aborted) throw new Error('Analyse annulée');
          ctx.onProgress({ stage: 'condensation', message: `Regroupement des notes : ${i + 1} sur ${groups.length}…`, done: i, total: groups.length });
          merged.push(await call(`${head}Fusionne ces notes en une seule liste concise (mêmes horodatages [m:ss], sans doublon, sans rien inventer).\n\n${groups[i]}`));
        }
        level = merged;
      }
      ctx.onProgress({ stage: 'condensation', message: 'Rédaction de la fiche finale…' });
      material = `${chapters}Notes prises sur toute la vidéo (horodatées) :\n${level.join('\n\n') || '(aucun passage trouvé)'}${imgs.length && imgs.length < 6000 ? `\n\nDescription des images clés :\n${imgs}` : ''}`;
    }

    const rules =
      `Règles : réponds en français ; garde les horodatages au format [m:ss] (ou [h:mm:ss]) repris de la matière, sans en inventer ; ` +
      `n'invente aucun fait absent de la matière ; reste concis.` +
      (hasImgs ? ` Dernière ligne : « IMAGES: » suivie des numéros des images clés qui illustrent vraiment le propos (ex. « IMAGES: 2, 5 ») ou « IMAGES: aucune ».` : '');
    const task = demande
      ? `Demande de l'utilisateur : « ${demande} »\nProduis une fiche Markdown avec exactement ces sections :\n## Réponse\n(réponse directe et concise à la demande, avec les horodatages utiles ; si la vidéo n'y répond pas, dis-le)\n## Passages pertinents\n(une puce par passage : [m:ss] titre court — une à trois phrases ou citation exacte)`
      : `Produis une fiche Markdown avec exactement ces sections :\n## Résumé\n(3 à 5 phrases)\n## Chapitres\n(une ligne par chapitre : [m:ss] titre — idée principale)\n## Points clés\n(5 à 10 puces, chacune avec [m:ss])\n## Citations\n(2 à 4 citations exactes entre guillemets, chacune avec [m:ss])`;
    return call(`${head}${task}\n${rules}\n\n${material}`);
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
