// Liens YouTube, horodatages et leurs formats : le socle commun du module Vidéo (video.ts et video-facts.ts).
// Sans Electron ni accès au disque : testable hors de l'appli.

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

/** Motif d'un horodatage « m:ss » ou « h:mm:ss » (sans ancre, pour être inséré dans d'autres expressions). */
export const TS = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{2}`;
