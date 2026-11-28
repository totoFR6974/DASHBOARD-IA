// Outils du module Vidéo : yt-dlp (métadonnées, sous-titres, audio, vidéo basse définition) et ffmpeg (images clés,
// conversion audio). Rien n'est embarqué dans l'appli : les binaires sont téléchargés une fois, sur un clic, dans
// <données>/tools/video/, en version FIGÉE et avec une empreinte SHA-256 vérifiée (fichier rejeté si elle diffère).
// Un yt-dlp / ffmpeg déjà présent dans le PATH est utilisé tel quel (rien à télécharger).
//  - yt-dlp : release officielle GitHub yt-dlp/yt-dlp (empreintes du fichier SHA2-256SUMS de la release),
//    yt-dlp.exe sous Windows, yt-dlp_macos (binaire universel Intel + Apple Silicon) sous macOS ;
//  - ffmpeg : builds statiques de la release « b6.1.1 » du dépôt eugeneware/ffmpeg-static (ffmpeg 6.1.1, un seul
//    fichier compressé par plateforme), empreintes SHA-256 publiées par GitHub pour chaque fichier de la release.
// Sans Electron (testable hors de l'appli).
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, chmodSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { ModuleProgress } from '../shared/types';
import { exeName, IS_MAC, macToolDirs, mergePath, pathDelimiter } from './platform';

export type ToolName = 'yt-dlp' | 'ffmpeg';

interface ToolAsset {
  /** Adresse de téléchargement (HTTPS, GitHub uniquement). */
  url: string;
  /** Taille du fichier téléchargé (octets). */
  size: number;
  /** Empreinte SHA-256 du fichier téléchargé. */
  sha256: string;
  /** Fichier compressé en gzip : décompressé après vérification. */
  gz?: boolean;
  /** Taille du programme sur le disque (octets), pour annoncer la place occupée. */
  disk: number;
}

/** Version figée de yt-dlp (release du 23/11/2026). */
export const YTDLP_VERSION = '2026.11.23';
/** Version figée de ffmpeg (builds eugeneware/ffmpeg-static b6.1.1). */
export const FFMPEG_VERSION = '6.1.1';

const YTDLP_BASE = `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}`;
const FFMPEG_BASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1';

export const TOOL_ASSETS: Record<ToolName, Record<string, ToolAsset>> = {
  'yt-dlp': {
    'win32-x64': { url: `${YTDLP_BASE}/yt-dlp.exe`, size: 23627865, sha256: '622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c', disk: 23627865 },
    'darwin-arm64': { url: `${YTDLP_BASE}/yt-dlp_macos`, size: 37478576, sha256: '57654854886d0398a798895aadf5173e2749fbb5e249b9f3728022ab376e11fb', disk: 37478576 },
    'darwin-x64': { url: `${YTDLP_BASE}/yt-dlp_macos`, size: 37478576, sha256: '57654854886d0398a798895aadf5173e2749fbb5e249b9f3728022ab376e11fb', disk: 37478576 },
  },
  ffmpeg: {
    'win32-x64': { url: `${FFMPEG_BASE}/ffmpeg-win32-x64.gz`, size: 29581307, sha256: '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77', gz: true, disk: 82797568 },
    'darwin-arm64': { url: `${FFMPEG_BASE}/ffmpeg-darwin-arm64.gz`, size: 19246198, sha256: '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa', gz: true, disk: 45568216 },
    'darwin-x64': { url: `${FFMPEG_BASE}/ffmpeg-darwin-x64.gz`, size: 25296431, sha256: '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106', gz: true, disk: 78862176 },
  },
};

/** Clé de plateforme des binaires : Windows (même sur ARM, via l'émulation x64) et macOS Intel / Apple Silicon. */
export function toolPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  if (platform === 'win32') return 'win32-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  return null;
}

/** Adresses autorisées pour le téléchargement des outils (GitHub : release puis redirection vers ses fichiers). */
export function isAllowedToolUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    return u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

export interface ToolLocation {
  /** Chemin du programme, ou null s'il est introuvable. */
  path: string | null;
  /** 'path' : déjà présent sur le PC (PATH) · 'hub' : installé par le hub. */
  source: 'path' | 'hub' | null;
}

export interface VideoToolsStatus {
  ytdlp: ToolLocation;
  ffmpeg: ToolLocation;
  /** Plateforme prise en charge pour le téléchargement (sinon seuls les outils déjà installés servent). */
  supported: boolean;
  /** Octets à télécharger pour compléter (0 si tout est là). */
  missingBytes: number;
  /** Place occupée par les outils installés par le hub. */
  diskBytes: number;
  /** Place prévue pour ce qui manque. */
  missingDiskBytes: number;
  installing: boolean;
  progress?: ModuleProgress;
  error?: string;
}

/** Chemin d'un exécutable dans un PATH (Windows : ';' et .exe ; macOS : + dossiers habituels de Homebrew). */
export function findExecutable(base: string, pathEnv: string = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = existsSync): string | null {
  const merged = mergePath([pathEnv, ...(platform === 'darwin' ? macToolDirs() : [])], platform);
  const name = exeName(base, platform);
  for (const dir of merged.split(pathDelimiter(platform))) {
    if (!dir) continue;
    const p = join(dir, name);
    if (exists(p)) return p;
  }
  return null;
}

export class VideoTools {
  private abort: AbortController | null = null;
  private progress: ModuleProgress | undefined;
  private error: string | undefined;

  constructor(
    /** <données>/tools/video */
    readonly dir: string,
    private emit: () => void = () => undefined,
    /** Recherche d'un outil déjà installé (remplaçable dans les tests). */
    private find: (base: string) => string | null = (b) => findExecutable(b),
  ) {}

  private hubPath(tool: ToolName): string {
    return join(this.dir, exeName(tool));
  }

  locate(tool: ToolName): ToolLocation {
    const own = this.hubPath(tool);
    // Priorité au programme déjà présent sur le PC ; sinon celui que le hub a téléchargé.
    const onPath = this.find(tool);
    if (onPath) return { path: onPath, source: 'path' };
    if (existsSync(own) && statSync(own).size > 0) return { path: own, source: 'hub' };
    return { path: null, source: null };
  }

  private asset(tool: ToolName): ToolAsset | null {
    const key = toolPlatform();
    return key ? TOOL_ASSETS[tool][key] ?? null : null;
  }

  status(): VideoToolsStatus {
    const ytdlp = this.locate('yt-dlp');
    const ffmpeg = this.locate('ffmpeg');
    let missingBytes = 0;
    let missingDiskBytes = 0;
    for (const [tool, loc] of [['yt-dlp', ytdlp], ['ffmpeg', ffmpeg]] as const) {
      if (loc.path) continue;
      const a = this.asset(tool);
      if (a) {
        missingBytes += a.size;
        missingDiskBytes += a.disk;
      }
    }
    let diskBytes = 0;
    for (const tool of ['yt-dlp', 'ffmpeg'] as const) {
      const p = this.hubPath(tool);
      if (existsSync(p)) diskBytes += statSync(p).size;
    }
    return {
      ytdlp,
      ffmpeg,
      supported: !!toolPlatform(),
      missingBytes,
      diskBytes,
      missingDiskBytes,
      installing: !!this.abort,
      progress: this.abort ? this.progress : undefined,
      error: this.abort ? undefined : this.error,
    };
  }

  /** Tout est là (outils sur le PC ou installés par le hub) ? */
  ready(): boolean {
    const s = this.status();
    return !!s.ytdlp.path && !!s.ffmpeg.path;
  }

  /** Dossier à ajouter au PATH des processus lancés (ffmpeg installé par le hub, pour yt-dlp). */
  ffmpegDir(): string | null {
    const p = this.locate('ffmpeg').path;
    return p ? dirname(p) : null;
  }

  /** Télécharge les outils manquants (flux .part, taille et SHA-256 vérifiés, annulable). */
  async install(): Promise<VideoToolsStatus> {
    if (this.abort) throw new Error('Les outils vidéo sont déjà en cours de téléchargement');
    if (!toolPlatform()) throw new Error('Téléchargement non pris en charge sur ce système : installe yt-dlp et ffmpeg toi-même (ils seront trouvés dans le PATH).');
    const todo = (['yt-dlp', 'ffmpeg'] as const).filter((t) => !this.locate(t).path);
    this.abort = new AbortController();
    this.error = undefined;
    const signal = this.abort.signal;
    try {
      const total = todo.reduce((s, t) => s + this.asset(t)!.size, 0);
      let done = 0;
      mkdirSync(this.dir, { recursive: true });
      for (const tool of todo) {
        const a = this.asset(tool)!;
        await this.fetchVerified(tool, a, signal, (received) => {
          this.progress = { step: tool === 'yt-dlp' ? `yt-dlp ${YTDLP_VERSION}` : `ffmpeg ${FFMPEG_VERSION}`, receivedBytes: done + received, totalBytes: total };
          this.emit();
        });
        done += a.size;
      }
      this.progress = undefined;
      return this.status();
    } catch (err: any) {
      this.progress = undefined;
      this.error = signal.aborted ? 'Téléchargement annulé' : `Téléchargement des outils vidéo échoué : ${err?.message ?? err}`;
      throw new Error(this.error);
    } finally {
      this.abort = null;
      this.emit();
    }
  }

  private async fetchVerified(tool: ToolName, a: ToolAsset, signal: AbortSignal, onBytes: (received: number) => void): Promise<void> {
    if (!isAllowedToolUrl(a.url)) throw new Error('Adresse de téléchargement refusée');
    const dest = this.hubPath(tool);
    if (!resolve(dest).startsWith(resolve(this.dir) + sep)) throw new Error('Chemin d’outil invalide');
    const part = `${dest}.part`;
    const res = await fetch(a.url, { redirect: 'follow', signal, headers: { 'User-Agent': 'hub-ia' } });
    if (!res.ok || !res.body) throw new Error(`Téléchargement impossible (${res.status}) : ${tool}`);
    // Une redirection ne doit mener qu'aux serveurs de fichiers de GitHub.
    if (res.url && !isAllowedToolUrl(res.url)) throw new Error('Redirection vers un serveur non autorisé');
    const hash = createHash('sha256');
    let received = 0;
    let lastEmit = 0;
    const body = Readable.fromWeb(res.body as any);
    body.on('data', (chunk: Buffer) => {
      received += chunk.length;
      hash.update(chunk);
      const now = Date.now();
      if (now - lastEmit > 400) {
        lastEmit = now;
        onBytes(received);
      }
    });
    try {
      await pipeline(body, createWriteStream(part), { signal });
      if (received !== a.size) throw new Error(`Fichier incomplet : ${tool}`);
      if (hash.digest('hex') !== a.sha256) throw new Error(`Empreinte SHA-256 inattendue : ${tool} (fichier rejeté)`);
      if (a.gz) {
        const raw = `${dest}.raw`;
        await pipeline(createReadStream(part), createGunzip(), createWriteStream(raw), { signal });
        rmSync(part, { force: true });
        renameSync(raw, dest);
      } else {
        renameSync(part, dest);
      }
      if (process.platform !== 'win32') chmodSync(dest, 0o755);
      onBytes(received);
    } catch (err) {
      rmSync(part, { force: true });
      rmSync(`${dest}.raw`, { force: true });
      throw err;
    }
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** Supprime les outils installés par le hub (jamais ceux du PATH). */
  remove(): VideoToolsStatus {
    if (this.abort) throw new Error('Téléchargement en cours : annule-le d’abord');
    if (existsSync(this.dir)) {
      for (const f of readdirSync(this.dir)) {
        if (/^(yt-dlp|ffmpeg)(\.exe)?(\.part|\.raw)?$/.test(f)) rmSync(join(this.dir, f), { force: true });
      }
    }
    this.error = undefined;
    this.emit();
    return this.status();
  }
}

/** Environnement des processus lancés : le dossier de ffmpeg en tête du PATH (yt-dlp en a besoin pour certaines étapes). */
export function toolEnv(tools: VideoTools): NodeJS.ProcessEnv {
  const dir = tools.ffmpegDir();
  return { ...process.env, PATH: mergePath([dir, process.env.PATH, ...(IS_MAC ? macToolDirs() : [])]), PYTHONIOENCODING: 'utf-8' };
}
