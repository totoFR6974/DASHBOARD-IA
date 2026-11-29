// Vérifications HORS LIGNE des outils du module Vidéo sur chaque plateforme (surtout macOS Apple Silicon, qu'on ne peut
// pas lancer depuis Windows) : table des binaires, droits d'exécution, quarantaine, PATH du Finder, noms accentués.
// `SELFTEST_ONLY=video npm run selftest` (appelé aussi par le test complet). Aucun réseau, aucune IA, aucun yt-dlp ni ffmpeg.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveRootDir } from './data-root';
import { exeName, macToolDirs } from './platform';
import { WhisperBridge } from './video';
import { checkRuns, finalizeBinary, findExecutable, FFMPEG_VERSION, TOOL_ASSETS, toolEnv, toolPlatform, VideoTools, YTDLP_VERSION } from './video-tools';

type Check = (ok: boolean, label: string) => void;

export async function testVideoTools(check: Check): Promise<void> {
  console.log('\nOutils vidéo par plateforme (hors ligne)');
  const root = mkdtempSync(join(tmpdir(), 'hub-vtools-'));
  try {
    // ---------- Table des binaires ----------
    const expectYt: Record<string, string> = { 'win32-x64': 'yt-dlp.exe', 'darwin-arm64': 'yt-dlp_macos', 'darwin-x64': 'yt-dlp_macos' };
    let table = true;
    for (const [key, file] of Object.entries(expectYt)) {
      const y = TOOL_ASSETS['yt-dlp'][key];
      const f = TOOL_ASSETS.ffmpeg[key];
      table &&= !!y && !!f && y.url === `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${file}` && !y.gz;
      table &&= f.url === `https://github.com/eugeneware/ffmpeg-static/releases/download/b${FFMPEG_VERSION}/ffmpeg-${key}.gz` && f.gz === true;
    }
    check(table, 'binaires : yt-dlp.exe / yt-dlp_macos et ffmpeg-<plateforme>.gz (b6.1.1) pour Windows, Mac Apple Silicon et Mac Intel');
    check(TOOL_ASSETS['yt-dlp']['darwin-arm64'].sha256 === TOOL_ASSETS['yt-dlp']['darwin-x64'].sha256 && TOOL_ASSETS['yt-dlp']['darwin-arm64'].url === TOOL_ASSETS['yt-dlp']['darwin-x64'].url, 'binaires : yt-dlp_macos est le même fichier universel (Intel + Apple Silicon) sur les deux Mac');
    check(TOOL_ASSETS.ffmpeg['darwin-arm64'].sha256 !== TOOL_ASSETS.ffmpeg['darwin-x64'].sha256 && toolPlatform('darwin', 'arm64') === 'darwin-arm64', 'binaires : ffmpeg arm64 distinct de x64, choisi selon process.arch');

    // ---------- Droits d'exécution + quarantaine ----------
    const calls: string[] = [];
    const deps = { chmod: (p: string, m: number) => void calls.push(`chmod ${m.toString(8)} ${p}`), xattr: (a: string[]) => void calls.push(`xattr ${a.join(' ')}`) };
    finalizeBinary('/x/ffmpeg', 'win32', deps);
    check(calls.length === 0, 'finalizeBinary Windows : rien à faire (pas de bit d’exécution)');
    finalizeBinary('/x/ffmpeg', 'darwin', deps);
    check(calls.join('|') === 'chmod 755 /x/ffmpeg|xattr -d com.apple.quarantine /x/ffmpeg', `finalizeBinary macOS : chmod 755 puis xattr -d com.apple.quarantine (${calls.join(' | ')})`);
    calls.length = 0;
    finalizeBinary('/x/ffmpeg', 'linux', deps);
    check(calls.join('|') === 'chmod 755 /x/ffmpeg', 'finalizeBinary Linux : chmod seulement');
    let threw = false;
    try {
      finalizeBinary('/x/ffmpeg', 'darwin', { chmod: () => undefined, xattr: () => { throw new Error('No such xattr: com.apple.quarantine'); } });
    } catch {
      threw = true;
    }
    check(!threw, 'finalizeBinary macOS : attribut de quarantaine absent (xattr en erreur) → aucune erreur bloquante');
    if (process.platform !== 'win32') {
      const f = join(root, 'prog');
      writeFileSync(f, '#!/bin/sh\nexit 0\n');
      chmodSync(f, 0o600);
      finalizeBinary(f);
      check((statSync(f).mode & 0o777) === 0o755, 'finalizeBinary (réel) : fichier en 755');
      // locate : un binaire du hub dont le bit d'exécution s'est perdu est réparé.
      const tdirX = join(root, 'tools-x');
      mkdirSync(tdirX, { recursive: true });
      writeFileSync(join(tdirX, 'ffmpeg'), 'x');
      chmodSync(join(tdirX, 'ffmpeg'), 0o644);
      new VideoTools(tdirX, undefined, () => null).locate('ffmpeg');
      check((statSync(join(tdirX, 'ffmpeg')).mode & 0o111) !== 0, 'VideoTools.locate : bit d’exécution perdu → rétabli');
    }

    // ---------- PATH sur macOS (appli lancée depuis le Finder) ----------
    const finderPath = '/usr/bin:/bin:/usr/sbin:/sbin';
    const home = '/Users/test';
    const present = new Set(['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/yt-dlp']);
    const exists = (p: string) => present.has(p);
    const ff = findExecutable('ffmpeg', finderPath, 'darwin', exists, home);
    const yt = findExecutable('yt-dlp', finderPath, 'darwin', exists, home);
    check(ff === '/opt/homebrew/bin/ffmpeg', `findExecutable macOS : /opt/homebrew/bin trouvé malgré le PATH du Finder (${ff})`);
    check(yt === '/usr/local/bin/yt-dlp', `findExecutable macOS : /usr/local/bin (Homebrew Intel) trouvé (${yt})`);
    check(findExecutable('yt-dlp', finderPath, 'darwin', (p) => p === '/Users/test/.local/bin/yt-dlp', home) === '/Users/test/.local/bin/yt-dlp', 'findExecutable macOS : ~/.local/bin (pipx, installateurs) trouvé');
    check(!ff!.includes('\\') && !ff!.endsWith('.exe') && !yt!.endsWith('.exe'), 'findExecutable macOS : séparateurs « / », jamais « .exe »');
    check(findExecutable('ffmpeg', 'C:\\a;C:\\b', 'win32', (p) => p === 'C:\\b\\ffmpeg.exe') === 'C:\\b\\ffmpeg.exe', 'findExecutable Windows : séparateur « ; », .exe, « \\ »');
    check(findExecutable('ffmpeg', finderPath, 'darwin', () => false, home) === null, 'findExecutable macOS : introuvable → null');
    // Le PATH de l'utilisateur garde la priorité sur les dossiers par défaut.
    const first = findExecutable('ffmpeg', '/mon/bin:/usr/bin', 'darwin', (p) => p === '/mon/bin/ffmpeg' || p === '/opt/homebrew/bin/ffmpeg', home);
    check(first === '/mon/bin/ffmpeg', 'findExecutable macOS : le PATH existant passe avant les dossiers par défaut');
    check(macToolDirs(home).includes('/opt/homebrew/bin') && macToolDirs(home).includes('/usr/local/bin'), 'macToolDirs : Homebrew Apple Silicon et Intel');

    // toolEnv : ffmpeg du hub en tête, dossiers Homebrew en queue, séparateur de la plateforme.
    const envMac = toolEnv({ ffmpegDir: () => '/Users/test/Library/Application Support/Hub IA/tools/video' }, 'darwin', { PATH: finderPath, HOME: home });
    const parts = (envMac.PATH ?? '').split(':');
    check(parts[0] === '/Users/test/Library/Application Support/Hub IA/tools/video' && parts.includes('/opt/homebrew/bin') && parts.includes('/usr/local/bin') && parts.indexOf('/usr/bin') < parts.indexOf('/opt/homebrew/bin'), 'toolEnv macOS : dossier ffmpeg du hub en tête, PATH du Finder puis Homebrew');
    check(new Set(parts).size === parts.length && envMac.PYTHONIOENCODING === 'utf-8', 'toolEnv macOS : pas de doublon, sortie des programmes en UTF-8');
    const envWin = toolEnv({ ffmpegDir: () => 'C:\\hub\\tools' }, 'win32', { Path: 'C:\\Windows;C:\\Windows\\System32' });
    check(envWin.Path === 'C:\\hub\\tools;C:\\Windows;C:\\Windows\\System32' && !('PATH' in envWin), 'toolEnv Windows : la variable « Path » est remplacée (pas de seconde clé « PATH »), séparateur « ; »');
    check(toolEnv({ ffmpegDir: () => null }, 'darwin', { PATH: '/usr/bin' }).PATH?.startsWith('/usr/bin:') === true, 'toolEnv : sans ffmpeg du hub, le PATH commence par celui de l’utilisateur');

    // ---------- Lancement réel : sans shell, noms accentués ----------
    // Un programme qui démarre : vérification de version réussie ; un programme qui s'arrête aussitôt : erreur claire.
    let ok = true;
    try {
      await checkRuns(process.execPath, 'yt-dlp', process.platform, 20_000); // node --version
    } catch {
      ok = false;
    }
    check(ok, 'checkRuns : un programme qui répond à --version est accepté');
    let msg = '';
    try {
      await checkRuns(process.execPath, 'ffmpeg', 'darwin', 20_000); // node -hide_banner -version : option inconnue → code ≠ 0
    } catch (err: any) {
      msg = String(err?.message ?? err);
    }
    check(/s'est arrêté dès le lancement/.test(msg) && /Homebrew/.test(msg), `checkRuns : programme qui s’arrête → erreur claire avec la solution macOS (${msg.slice(0, 60)}…)`);
    msg = '';
    try {
      await checkRuns(join(root, 'inexistant'), 'ffmpeg');
    } catch (err: any) {
      msg = String(err?.message ?? err);
    }
    check(/ne se lance pas/.test(msg), 'checkRuns : programme introuvable → erreur claire');

    // Nom de fichier accentué, avec espaces et apostrophe : transmis tel quel (spawn sans shell), lu et écrit sans altération.
    const accented = join(root, 'Vidéo — l’été à Noël (été 2026).txt');
    writeFileSync(accented, 'ok');
    const arg = 'été & "guillemets" $HOME `x` ; 日本語';
    const r = spawnSync(process.execPath, ['-e', 'const fs=require("fs");process.stdout.write(JSON.stringify([process.argv[1], fs.readFileSync(process.argv[2],"utf8")]))', arg, accented], { encoding: 'utf8', windowsHide: true });
    let echoed: string[] = [];
    try {
      echoed = JSON.parse(r.stdout);
    } catch {
      /* sortie illisible : échec ci-dessous */
    }
    check(echoed[0] === arg && echoed[1] === 'ok', 'spawn sans shell : arguments et nom de fichier accentués, espaces, guillemets et « $ » transmis sans altération');

    // ---------- Annulation de Whisper : l'interface est prévenue (données vides) ----------
    {
      const sent: { id: string; bytes: number }[] = [];
      const bridge = new WhisperBridge((id, pcm) => void sent.push({ id, bytes: pcm.byteLength }));
      const ac = new AbortController();
      const p = bridge.request(Buffer.alloc(64), ac.signal).then(() => 'ok', (e) => String(e?.message ?? e));
      ac.abort();
      const r1 = await p;
      check(r1 === 'Analyse annulée' && sent.length === 2 && sent[0].bytes === 64 && sent[1].bytes === 0 && sent[1].id === sent[0].id, 'WhisperBridge : annulation → demande d’arrêt (données vides, même identifiant) envoyée à l’interface');
      sent.length = 0;
      const r2 = await bridge.request(Buffer.alloc(8), new AbortController().signal, 30).then(() => 'ok', (e) => String(e?.message ?? e));
      check(/pas répondu à temps/.test(r2) && sent.length === 2 && sent[1].bytes === 0, 'WhisperBridge : délai dépassé → même demande d’arrêt');
      sent.length = 0;
      const ok = bridge.request(Buffer.alloc(8), new AbortController().signal).then(() => 'ok');
      bridge.done(sent[0].id, []);
      check((await ok) === 'ok' && sent.length === 1, 'WhisperBridge : réponse normale → aucune demande d’arrêt');
    }

    // ---------- Dossier des données et configuration de l'appli Mac ----------
    const mac = resolveRootDir({ appDir: '/app', isPackaged: true, appDataDir: '/Users/test/Library/Application Support', smoke: false });
    check(/Library[\\/]Application Support[\\/]Hub IA$/.test(mac), `données sur Mac : ~/Library/Application Support/Hub IA (${mac})`);
    check(exeName('ffmpeg', 'darwin') === 'ffmpeg' && exeName('ffmpeg', 'win32') === 'ffmpeg.exe', 'exeName : .exe seulement sous Windows');

    const base = [join(__dirname, '..'), join(__dirname, '..', '..'), process.cwd()].find((d) => existsSync(join(d, 'package.json')));
    if (base) {
      const pkg = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'));
      const m = pkg.build?.mac ?? {};
      // Hardened runtime désactivé + signature ad hoc : rien n'empêche l'appli de lancer des programmes téléchargés.
      // S'il est un jour activé, il faudra des entitlements (JIT / mémoire exécutable pour le moteur Chromium) : on l'impose ici.
      check(m.hardenedRuntime === false || !!m.entitlements, 'electron-builder (mac) : hardenedRuntime désactivé, ou entitlements fournis');
      check(m.identity === '-' && m.notarize === false, 'electron-builder (mac) : signature ad hoc, sans notarisation');
      const wf = join(base, '.github', 'workflows', 'build-mac.yml');
      if (existsSync(wf)) check(/workflow_dispatch:/.test(readFileSync(wf, 'utf8')), 'workflow Mac : déclenchable à la main sans release (workflow_dispatch)');
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
