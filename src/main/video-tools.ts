// Outils du module Vidéo : yt-dlp (métadonnées, sous-titres, audio, vidéo basse définition) et ffmpeg (images clés,
// conversion audio). Rien n'est embarqué dans l'appli : les binaires sont téléchargés une fois, sur un clic, dans
// <données>/tools/video/, en version FIGÉE et avec une empreinte SHA-256 vérifiée (fichier rejeté si elle diffère).
// Un yt-dlp / ffmpeg déjà présent dans le PATH est utilisé tel quel (rien à télécharger).
//  - yt-dlp : release officielle GitHub yt-dlp/yt-dlp (empreintes du fichier SHA2-256SUMS de la release),
//    yt-dlp.exe sous Windows, yt-dlp_macos (binaire universel Intel + Apple Silicon) sous macOS ;
//  - ffmpeg : builds statiques de la release « b6.1.1 » du dépôt eugeneware/ffmpeg-static (ffmpeg 6.1.1, un seul
//    fichier compressé par plateforme), empreintes SHA-256 publiées par GitHub pour chaque fichier de la release.
// Sans Electron (testable hors de l'appli).
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, chmodSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, posix, resolve, sep, win32 } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { ModuleProgress } from '../shared/types';
import { exeName, macToolDirs, mergePath, pathDelimiter } from './platform';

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

/** Fichier ordinaire (pas un dossier) et, hors Windows, exécutable : sinon un « ffmpeg » non exécutable du PATH ferait échouer le spawn. */
function isRunnableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Chemin d'un exécutable dans un PATH (Windows : ';' et .exe ; macOS : + dossiers habituels de Homebrew et de
 * ~/.local/bin, car une appli lancée depuis le Finder n'a pas le PATH du Terminal). Les chemins sont construits avec
 * la syntaxe de la plateforme visée (testable depuis Windows).
 */
export function findExecutable(base: string, pathEnv: string = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = isRunnableFile, home?: string): string | null {
  const merged = mergePath([pathEnv, ...(platform === 'darwin' ? macToolDirs(home) : [])], platform);
  const name = exeName(base, platform);
  const joinFor = platform === 'win32' ? win32.join : posix.join;
  for (const dir of merged.split(pathDelimiter(platform))) {
    if (!dir) continue;
    const p = joinFor(dir, name);
    if (exists(p)) return p;
  }
  return null;
}

/**
 * Après téléchargement : droits d'exécution (755) et, sur macOS, retrait de l'attribut de quarantaine Gatekeeper.
 * Un fichier écrit par l'appli elle-même via Node n'a normalement PAS cet attribut (seuls les navigateurs, AirDrop,
 * Mail… le posent) ; le retrait est donc une simple précaution, sans effet ni erreur si l'attribut est absent
 * (xattr sort alors en erreur : ignorée). Aucune erreur ici ne bloque l'installation.
 */
export function finalizeBinary(
  file: string,
  platform: NodeJS.Platform = process.platform,
  deps: { chmod?: (p: string, mode: number) => void; xattr?: (args: string[]) => void } = {},
): void {
  if (platform === 'win32') return;
  (deps.chmod ?? chmodSync)(file, 0o755);
  if (platform !== 'darwin') return;
  try {
    (deps.xattr ?? ((args) => void spawnSync('/usr/bin/xattr', args, { stdio: 'ignore', timeout: 10_000 })))(['-d', 'com.apple.quarantine', file]);
  } catch {
    /* xattr absent ou attribut absent : rien à retirer */
  }
}

/**
 * Lance le programme installé avec son option de version : détecte tout de suite un binaire qui ne démarre pas
 * (mauvaise architecture, signature refusée par macOS : processus tué par un signal, droits). Un délai dépassé
 * (premier lancement lent de yt-dlp, antivirus) n'est PAS une erreur.
 */
export async function checkRuns(file: string, tool: ToolName, platform: NodeJS.Platform = process.platform, timeoutMs = 60_000): Promise<void> {
  const args = tool === 'ffmpeg' ? ['-hide_banner', '-version'] : ['--version'];
  await new Promise<void>((done, fail) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    } catch (err: any) {
      return fail(new Error(`${tool} ne se lance pas : ${err?.message ?? err}`));
    }
    const timer = setTimeout(() => {
      child.kill();
      done();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      fail(new Error(`${tool} ne se lance pas : ${err.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return done();
      const mac = platform === 'darwin' ? ' macOS a peut-être refusé ce programme (signature ou quarantaine) : réinstalle-le avec Homebrew (brew install yt-dlp ffmpeg), il sera alors utilisé à la place.' : '';
      fail(new Error(`${tool} s'est arrêté dès le lancement (${signal ?? `code ${code}`}).${mac}`));
    });
  });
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
    if (existsSync(own) && statSync(own).size > 0) {
      // Fichier restauré d'une sauvegarde ou d'une archive : le bit d'exécution a pu se perdre (macOS / Linux).
      if (process.platform !== 'win32') {
        try {
          accessSync(own, constants.X_OK);
        } catch {
          try {
            chmodSync(own, 0o755);
          } catch {
            /* dossier en lecture seule : le lancement échouera avec un message clair */
          }
        }
      }
      return { path: own, source: 'hub' };
    }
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
      finalizeBinary(dest);
      try {
        await checkRuns(dest, tool);
      } catch (err) {
        rmSync(dest, { force: true }); // un programme qui ne se lance pas ne doit pas rester « installé »
        throw err;
      }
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

/**
 * Environnement des processus lancés : le dossier de ffmpeg en tête du PATH (yt-dlp en a besoin pour certaines
 * étapes), puis le PATH actuel, puis (macOS) les dossiers habituels de Homebrew : yt-dlp y cherche aussi ffprobe.
 */
export function toolEnv(tools: Pick<VideoTools, 'ffmpegDir'>, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = tools.ffmpegDir();
  const out: NodeJS.ProcessEnv = { ...env, PYTHONIOENCODING: 'utf-8' };
  // Windows : la variable s'appelle « Path » (copie d'process.env = objet ordinaire, sensible à la casse) : on remplace
  // CETTE clé plutôt que d'en ajouter une seconde « PATH » dont l'ordre d'application serait indéterminé.
  const key = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  out[key] = mergePath([dir, out[key], ...(platform === 'darwin' ? macToolDirs() : [])], platform);
  return out;
}
