// Test de bout en bout de la transcription locale d'une vidéo SANS sous-titres (`--smoke=videowhisper`, Windows) :
// vraie analyse (ffmpeg → PCM 16 kHz → morceaux de 300 s → Whisper dans l'interface → paragraphes horodatés → fiche),
// avec un faux Ollama pour l'étape de rédaction (aucune IA réelle). Mesure le taux de mots reconnus, les horodatages,
// le découpage en morceaux, la progression, l'annulation (même au milieu d'un morceau) et les ffmpeg orphelins.
//
// Lancement : voir docs/RECETTE-WHISPER.md (`npm run smoke:videowhisper`). Variables :
//   HUB_VOICE_CACHE        dossier « whisper » déjà téléchargé (sinon aucun modèle : le test échoue franchement)
//   HUB_VIDEO_TOOLS_CACHE  dossier contenant ffmpeg.exe et yt-dlp.exe (sinon téléchargement réel, ~100 Mo)
//   HUB_VIDEO_FIXTURES     dossier des vidéos de test (défaut data/video-fixtures ; générées si absentes)
//   HUB_VIDEO_QUICK=1      saute le fichier de plus de 5 min et l'annulation en plein morceau (≈ 1 min au lieu de ≈ 5)
import type { BrowserWindow } from 'electron';
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseVideoInput, type VideoAnalyzer, type VideoProgress, type VideoResult } from './video';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').replace(/'/g, ' ').split(/\s+/).filter(Boolean);

/** Mots du texte de référence retrouvés, dans l'ordre (plus longue sous-suite commune), et mots du résultat qui sont justes. */
export function wordAccuracy(reference: string, heard: string): { recall: number; precision: number; refWords: number; heardWords: number } {
  const a = norm(reference);
  const b = norm(heard);
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  const lcs = prev[b.length];
  return { recall: a.length ? lcs / a.length : 0, precision: b.length ? lcs / b.length : 0, refWords: a.length, heardWords: b.length };
}

/** ffmpeg.exe encore vivants lancés depuis `toolsDir` (processus orphelins). */
function ffmpegProcesses(toolsDir: string): number[] {
  const ps = `Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${toolsDir.replace(/'/g, "''")}', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.ProcessId }`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  return String(r.stdout ?? '').split(/\s+/).filter(Boolean).map(Number);
}

export async function smokeVideoWhisper(win: BrowserWindow, outDir: string, _js: (code: string) => Promise<any>): Promise<void> {
  if (process.platform !== 'win32') throw new Error('videowhisper : voix de synthèse Windows (SAPI) requise pour générer les vidéos de test');
  const hub = (globalThis as { __hubSmoke?: any }).__hubSmoke;
  if (!hub) throw new Error('videowhisper : hub de test introuvable');
  const appDir = resolve(outDir, '..', '..');
  const quick = process.env.HUB_VIDEO_QUICK === '1';
  const failures: string[] = [];
  const results: Record<string, unknown> = {};
  const expect = (ok: boolean, label: string) => {
    console.log(`  ${ok ? '✔' : '✘'} ${label}`);
    if (!ok) failures.push(label);
  };

  // ---------- Outils, modèle Whisper, vidéos de test ----------
  const toolsDir = join(outDir, 'tools', 'video');
  mkdirSync(toolsDir, { recursive: true });
  const toolsCache = process.env.HUB_VIDEO_TOOLS_CACHE;
  if (toolsCache && existsSync(join(toolsCache, 'ffmpeg.exe'))) {
    for (const f of ['ffmpeg.exe', 'yt-dlp.exe']) if (existsSync(join(toolsCache, f))) copyFileSync(join(toolsCache, f), join(toolsDir, f));
  } else {
    console.log('Outils vidéo : téléchargement réel (HUB_VIDEO_TOOLS_CACHE absent)…');
    await hub.video.install();
  }
  const voiceCache = process.env.HUB_VOICE_CACHE;
  if (voiceCache && existsSync(voiceCache)) cpSync(voiceCache, join(outDir, 'models', 'whisper'), { recursive: true });
  expect(hub.video.ready() && hub.voice.status().models.some((m: any) => m.installedVariants.length > 0), 'prérequis : ffmpeg, yt-dlp et un modèle Whisper installés');
  if (failures.length) throw new Error('videowhisper : prérequis manquants (HUB_VOICE_CACHE / HUB_VIDEO_TOOLS_CACHE)');
  const ffmpeg: string = hub.video.locate('ffmpeg').path;

  const fixtures = resolve(process.env.HUB_VIDEO_FIXTURES ?? join(appDir, 'data', 'video-fixtures'));
  const texte = join(appDir, 'scripts', 'video-whisper', 'texte-fr.txt');
  const make = (name: string, extra: string[]) => {
    if (existsSync(join(fixtures, name))) return;
    console.log(`Fixture ${name} : génération (voix SAPI)…`);
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(appDir, 'scripts', 'video-whisper', 'make-fixture.ps1'), '-Text', texte, '-Out', join(fixtures, name), '-Ffmpeg', ffmpeg, ...extra], { encoding: 'utf8', windowsHide: true, timeout: 300_000 });
    if (r.status !== 0) throw new Error(`génération de ${name} impossible : ${r.stderr || r.stdout}`);
  };
  make('court.mp4', ['-Paragraphs', '4']);
  if (!quick) make('long é.mp4', ['-Rate', '-3']);

  // ---------- Faux Ollama (rédaction de la fiche) ----------
  let chatCalls = 0;
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const send = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.startsWith('/api/tags')) return send({ models: [{ name: 'qwen3:14b', model: 'qwen3:14b', digest: 'x', size: 1, details: {} }] });
    if (url.startsWith('/api/version')) return send({ version: '0.12.0' });
    if (url.startsWith('/api/show')) return send({ capabilities: ['completion'], details: {}, model_info: {} });
    if (url.startsWith('/api/chat')) {
      chatCalls++;
      req.resume();
      return req.on('end', () => send({ message: { content: '## Résumé\n\nPrésentation d’un potager communautaire (fiche de test).\n\n## Points clés\n\n- [00:00] Introduction.\n' } }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  hub.settings.ollamaUrl = `http://127.0.0.1:${port}`;

  const analyzer: VideoAnalyzer = hub.videoAnalyzer;
  const run = async (file: string, signal = new AbortController().signal) => {
    const progress: (VideoProgress & { at: number })[] = [];
    const t0 = Date.now();
    const result = await analyzer.analyze(file, { images: false }, signal, (p) => progress.push({ ...p, at: Date.now() - t0 }));
    return { result, progress, ms: Date.now() - t0 };
  };
  const transcriptOf = (r: VideoResult) => JSON.parse(readFileSync(join(r.ficheDir, 'transcript.json'), 'utf8')) as { source: string; paragraphs: { start: number; end: number; text: string }[] };
  const reference = (name: string) => readFileSync(join(fixtures, name.replace(/\.mp4$/, '.txt')), 'utf8');

  /** Vérifications communes : mots reconnus, horodatages croissants, fiche écrite. */
  const check = (label: string, r: VideoResult, refFile: string, minRecall: number) => {
    const t = transcriptOf(r);
    const heard = t.paragraphs.map((p) => p.text).join(' ');
    const acc = wordAccuracy(reference(refFile), heard);
    console.log(`  ${label} : ${(acc.recall * 100).toFixed(1)} % des mots de référence reconnus (${acc.refWords} mots lus, ${acc.heardWords} entendus, précision ${(acc.precision * 100).toFixed(1)} %), ${t.paragraphs.length} paragraphes`);
    expect(t.source === 'whisper', `${label} : transcription locale (source whisper)`);
    expect(acc.recall >= minRecall, `${label} : au moins ${Math.round(minRecall * 100)} % des mots reconnus`);
    let mono = true;
    for (let i = 1; i < t.paragraphs.length; i++) if (t.paragraphs[i].start < t.paragraphs[i - 1].start) mono = false;
    expect(mono && t.paragraphs[0].start < 10, `${label} : horodatages croissants, le premier près de 0:00 (${t.paragraphs[0].start.toFixed(1)} s)`);
    // Cadence de parole à peu près constante : l'instant d'un paragraphe ≈ sa part de mots × durée (détecte un décalage de morceau).
    const total = norm(heard).length;
    let before = 0;
    let worst = 0;
    for (const p of t.paragraphs) {
      worst = Math.max(worst, Math.abs(p.start - (before / total) * r.duration));
      before += norm(p.text).length;
    }
    expect(worst < 25, `${label} : horodatages cohérents avec la position des mots (écart maximal ${worst.toFixed(1)} s sur ${Math.round(r.duration)} s)`);
    const last = t.paragraphs[t.paragraphs.length - 1];
    expect(last.end <= r.duration + 3 && last.end >= r.duration - 25, `${label} : dernier paragraphe fini vers la fin de la vidéo (${last.end.toFixed(1)} s / ${r.duration.toFixed(1)} s)`);
    expect(existsSync(r.fichePath) && /Résumé/.test(r.markdown), `${label} : fiche écrite`);
    return { ...acc, paragraphs: t.paragraphs.length, firstStart: t.paragraphs[0].start, lastEnd: last.end, worstShift: worst };
  };

  try {
    // ---------- 1. Vidéo courte (≈ 1 min 30) ----------
    console.log('\n1. Vidéo courte');
    const short = await run(join(fixtures, 'court.mp4'));
    const textStart = short.progress.find((p) => p.stage === 'texte' && /Transcription locale/.test(p.message));
    const textEnd = short.progress.find((p) => p.stage === 'images' || p.stage === 'condensation' || p.stage === 'fiche');
    const whisperMs = textStart && textEnd ? textEnd.at - textStart.at : short.ms;
    console.log(`  durée de la vidéo ${short.result.duration.toFixed(1)} s, analyse ${(short.ms / 1000).toFixed(1)} s dont Whisper ${(whisperMs / 1000).toFixed(1)} s`);
    results.court = { ...check('court', short.result, 'court.mp4', 0.85), analyseMs: short.ms, whisperMs, duree: short.result.duration };
    expect(short.progress.some((p) => /Conversion de l.audio/.test(p.message)) && short.progress.some((p) => /morceau 1 sur 1/.test(p.message) && p.total === 1 && p.done === 0), 'court : progression « Conversion », « morceau 1 sur 1 »');
    expect(chatCalls >= 1, 'court : rédaction demandée au (faux) Ollama');
    const tmp = join(short.result.ficheDir, 'tmp');
    expect(!existsSync(tmp), 'court : dossier temporaire supprimé');
    expect(ffmpegProcesses(toolsDir).length === 0, 'court : aucun ffmpeg resté actif');
    // Même fichier une 2e fois : cache, aucune transcription.
    const again = await run(join(fixtures, 'court.mp4'));
    expect(again.result.cached && again.progress.every((p) => !/Whisper/.test(p.message)), `court : 2e analyse = cache (${again.ms} ms)`);

    if (!quick) {
      // ---------- 2. Vidéo de plus de 5 min : deux morceaux, nom de fichier accentué ----------
      console.log('\n2. Vidéo de plus de 5 min (2 morceaux, nom accentué)');
      const long = await run(join(fixtures, 'long é.mp4'));
      const chunks = long.progress.filter((p) => /morceau \d+ sur \d+/.test(p.message));
      console.log(`  durée ${long.result.duration.toFixed(1)} s, analyse ${(long.ms / 1000).toFixed(1)} s ; progression : ${chunks.map((c) => `${c.message.replace(/^.*morceau /, '').replace('…', '')} à ${(c.at / 1000).toFixed(0)} s`).join(' | ')}`);
      expect(chunks.length === 2 && chunks[0].total === 2 && chunks[0].done === 0 && chunks[1].done === 1, 'long : progression « morceau 1 sur 2 » puis « morceau 2 sur 2 » (done/total)');
      expect(long.result.duration > 300, `long : plus de 5 min (${long.result.duration.toFixed(0)} s)`);
      const lt = transcriptOf(long.result);
      expect(lt.paragraphs.some((p) => p.start >= 300), 'long : des paragraphes après 5:00 (décalage du 2e morceau appliqué)');
      expect(lt.paragraphs.every((p) => p.end - p.start < 60), 'long : aucun paragraphe démesuré (coupure à 5:00 comprise)');
      results.long = { ...check('long', long.result, 'long é.mp4', 0.85), analyseMs: long.ms, duree: long.result.duration, chunks: chunks.map((c) => c.at) };
      expect(ffmpegProcesses(toolsDir).length === 0, 'long : aucun ffmpeg resté actif');
    }

    // ---------- 3. Annulation ----------
    console.log('\n3. Annulation');
    // 3a. Pendant la conversion audio de ffmpeg : le processus doit disparaître avec l'annulation.
    const src = quick ? 'court.mp4' : 'long é.mp4';
    const copyA = join(fixtures, `annulation-a - ${src.replace(/ é/, '')}`);
    copyFileSync(join(fixtures, src), copyA);
    {
      const ac = new AbortController();
      let seenConv = false;
      const p = analyzer.analyze(copyA, { images: false }, ac.signal, (pr) => {
        if (/Conversion de l.audio/.test(pr.message) && !seenConv) {
          seenConv = true;
          setTimeout(() => ac.abort(), 150);
        }
      });
      const t0 = Date.now();
      const err = await p.then(() => null, (e) => e as Error);
      const ms = Date.now() - t0;
      await wait(1500);
      const orphans = ffmpegProcesses(toolsDir);
      expect(seenConv && /annulée/i.test(err?.message ?? ''), `annulation pendant la conversion : « ${err?.message} » (${ms} ms)`);
      expect(orphans.length === 0, `annulation pendant la conversion : aucun ffmpeg orphelin (${orphans.length})`);
      expect(!existsSync(join(analyzer.dirFor(parseVideoInput(copyA).id), 'tmp')), 'annulation pendant la conversion : dossier temporaire supprimé');
    }
    // 3b. En plein milieu d'un morceau de Whisper : l'analyse s'arrête tout de suite ET le moteur redevient libre
    //     (sinon, la transcription suivante attend la fin du morceau annulé, jusqu'à plusieurs minutes).
    if (!quick) {
      const copyB = join(fixtures, 'annulation-b - long.mp4');
      copyFileSync(join(fixtures, 'long é.mp4'), copyB);
      const ac = new AbortController();
      let cancelledAt = 0;
      const p = analyzer.analyze(copyB, { images: false }, ac.signal, (pr) => {
        if (/morceau 1 sur 2/.test(pr.message) && !cancelledAt) {
          cancelledAt = Date.now();
          setTimeout(() => ac.abort(), 4000);
        }
      });
      const err = await p.then(() => null, (e) => e as Error);
      const rejectMs = Date.now() - cancelledAt - 4000;
      console.log(`  annulation au milieu du morceau 1 : « ${err?.message} », arrêt ${Math.max(0, rejectMs)} ms après la demande`);
      expect(/annulée/i.test(err?.message ?? '') && rejectMs < 2500, 'annulation en plein morceau : l’analyse s’arrête tout de suite');
      expect(ffmpegProcesses(toolsDir).length === 0, 'annulation en plein morceau : aucun ffmpeg orphelin');
      // Le moteur est-il libre ? Nouvelle analyse (autre fichier) juste après.
      const copyC = join(fixtures, 'annulation-c - court.mp4');
      copyFileSync(join(fixtures, 'court.mp4'), copyC);
      const after = await run(copyC);
      const textStart2 = after.progress.find((x) => /morceau 1 sur 1/.test(x.message));
      const textEnd2 = after.progress.find((x) => x.stage === 'condensation' || x.stage === 'fiche');
      const w2 = textStart2 && textEnd2 ? textEnd2.at - textStart2.at : after.ms;
      const base = (results.court as { whisperMs: number }).whisperMs;
      console.log(`  Whisper sur la vidéo courte juste après l'annulation : ${(w2 / 1000).toFixed(1)} s (référence ${(base / 1000).toFixed(1)} s)`);
      results.apresAnnulation = { whisperMs: w2, reference: base };
      expect(w2 < base * 2 + 5000, 'annulation en plein morceau : le moteur Whisper est libéré (pas d’attente de la fin du morceau annulé)');
      check('après annulation', after.result, 'court.mp4', 0.85);
    }
  } finally {
    server.close();
    writeFileSync(join(outDir, 'videowhisper-resultats.json'), JSON.stringify({ results, failures }, null, 2));
  }
  void win;
  console.log(`\nVidéo Whisper : ${failures.length ? `ÉCHEC (${failures.length})` : 'OK'}`);
  console.log(`Résultats : ${JSON.stringify(results)}`);
  if (failures.length) throw new Error(`videowhisper : ${failures.join(' ; ')}`);
}
