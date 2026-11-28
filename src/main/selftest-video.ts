// Vérifications HORS LIGNE du module « Vidéo » (aucun réseau, aucune IA, aucun yt-dlp ni ffmpeg lancé) :
// `SELFTEST_ONLY=video npm run selftest`. Appelé aussi par le test complet (selftest.ts).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { HUB_METHODS } from '../shared/types';
import { McpServer, PARENT_HEADER, VIDEO_TOOLS } from './mcp-server';
import { exeName } from './platform';
import {
  buildParagraphs,
  chooseSubtitle,
  dedupeRolling,
  extractImageChoice,
  extractSummary,
  formatChatFiche,
  formatTime,
  formatToolResult,
  frameCap,
  frameFileName,
  frameMinGap,
  ficheName,
  groupNotes,
  linkifyTimestamps,
  mapYtdlpError,
  parseSceneOutput,
  parseSrv3,
  parseTimestamp,
  parseVideoCommand,
  parseVideoInput,
  parseVtt,
  pickKeyframes,
  questionKey,
  relFromFiche,
  selectImages,
  splitForMapReduce,
  subtitlesToParagraphs,
  SUMMARY_MAX_CHARS,
  textAround,
  timeLink,
  VideoAnalyzer,
  WhisperBridge,
  youtubeId,
  type FrameInfo,
  type Paragraph,
  type VideoHost,
  type VideoMeta,
  type VideoResult,
} from './video';
import { findExecutable, isAllowedToolUrl, TOOL_ASSETS, toolPlatform, VideoTools } from './video-tools';

type Check = (ok: boolean, label: string) => void;

const ID = 'dQw4w9WgXcQ';
const YT = `https://www.youtube.com/watch?v=${ID}`;

/** Message de l'erreur d'une promesse rejetée (null si elle réussit). */
async function failure(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function throwsWith(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export async function testVideo(check: Check): Promise<void> {
  console.log('\nModule Vidéo (hors ligne)');
  const root = mkdtempSync(join(tmpdir(), 'hub-ia-video-test-'));
  try {
    testLinks(check, root);
    testTimestamps(check);
    testSubtitles(check);
    testFrames(check);
    testSplitting(check);
    testFicheText(check);
    testCache(check);
    testTools(check, root);
    await testAnalyzerCache(check, root);
    await testWhisperBridge(check);
    await testMcp(check);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// ---------- Liens et chemins ----------

function testLinks(check: Check, root: string): void {
  check(youtubeId(YT) === ID, 'youtube.com/watch?v= reconnu');
  check(youtubeId(`https://youtu.be/${ID}?t=30`) === ID, 'youtu.be reconnu');
  check(youtubeId(`https://www.youtube.com/shorts/${ID}`) === ID, 'shorts reconnu');
  check(youtubeId(`https://youtube.com.evil.org/watch?v=${ID}`) === null, 'faux domaine refusé');
  check(youtubeId(`https://user:pw@www.youtube.com/watch?v=${ID}`) === null, 'identifiants dans le lien refusés');
  check(youtubeId('https://www.youtube.com/watch?v=court') === null, 'identifiant invalide refusé');
  check(youtubeId('javascript:alert(1)') === null, 'schéma javascript: refusé');

  const abs = resolve(root, 'clip.mp4');
  const fsx = (size = 10) => ({ isFile: (p: string) => p === abs, stat: () => ({ size, mtimeMs: 5 }) });
  const yt = parseVideoInput(`  ${YT}&list=PL1  `);
  check(yt.kind === 'youtube' && yt.id === ID && yt.url === YT, 'lien YouTube normalisé (liste de lecture retirée)');
  const f1 = parseVideoInput(abs, fsx());
  const f2 = parseVideoInput(`"${abs}"`, fsx());
  const f3 = parseVideoInput(abs, fsx(11));
  check(f1.kind === 'file' && f1.id.startsWith('local-') && f1.id === f2.id, 'fichier local : identifiant stable (guillemets ignorés)');
  check(f1.id !== f3.id, 'fichier local modifié → autre identifiant (le cache ne sert pas une ancienne version)');
  check(/YouTube/.test(throwsWith(() => parseVideoInput('https://vimeo.com/123')) ?? ''), 'autre site refusé');
  check(/refusée/.test(throwsWith(() => parseVideoInput('file:///etc/passwd')) ?? ''), 'file:// refusé');
  check(/refusée/.test(throwsWith(() => parseVideoInput('ftp://hote/video.mp4')) ?? ''), 'ftp:// refusé');
  check(/COMPLET/.test(throwsWith(() => parseVideoInput('video.mp4', fsx())) ?? ''), 'chemin relatif refusé');
  check(/extension/.test(throwsWith(() => parseVideoInput(resolve(root, 'notes.txt'), { isFile: () => true, stat: () => ({ size: 1, mtimeMs: 1 }) })) ?? ''), 'extension non vidéo refusée');
  check(/introuvable/.test(throwsWith(() => parseVideoInput(resolve(root, 'absent.mp4'), fsx())) ?? ''), 'fichier absent : message clair');
  check(/Aucun/.test(throwsWith(() => parseVideoInput('   ')) ?? ''), 'entrée vide refusée');

  const c1 = parseVideoCommand(`/video ${YT} de quoi ça parle ?`);
  check(c1?.input === YT && c1.demande === 'de quoi ça parle ?', '/video lien + demande');
  const c2 = parseVideoCommand('/video "D:\\Mes vidéos\\a b.mp4" résume');
  check(c2?.input === 'D:\\Mes vidéos\\a b.mp4' && c2.demande === 'résume', '/video "chemin avec espaces" + demande');
  check(JSON.stringify(parseVideoCommand('/video')) === JSON.stringify({ input: '', demande: '' }), '/video seul');
  check(parseVideoCommand(`/video ${YT}`)?.demande === '', '/video sans demande');
  check(parseVideoCommand('/videos x') === null && parseVideoCommand('bonjour') === null, 'autres textes ignorés');
  check(isAbsolute(abs), 'chemin de test absolu');
}

// ---------- Horodatages ----------

function testTimestamps(check: Check): void {
  check(formatTime(125) === '2:05' && formatTime(3725) === '1:02:05' && formatTime(0) === '0:00' && formatTime(NaN) === '0:00', 'formatTime');
  check(parseTimestamp('1:02:05') === 3725 && parseTimestamp('2:05') === 125 && parseTimestamp('45') === 45 && Number.isNaN(parseTimestamp('a:b')), 'parseTimestamp');
  check(timeLink(YT, 125.9) === `${YT}&t=125s`, 'lien &t= (secondes entières)');
  check(timeLink('/chemin/local.mp4', 10) === '', 'fichier local : pas de lien');
  const md = linkifyTimestamps('voir [2:05] puis [1:02:05-1:03:00] et [0:10](https://x.org)', YT);
  check(md.includes(`[2:05](${YT}&t=125s)`) && md.includes(`[1:02:05–1:03:00](${YT}&t=3725s)`) && md.includes('[0:10](https://x.org)'), 'marqueurs [m:ss] → liens horodatés, liens existants intacts');
  check(linkifyTimestamps('à [2:05]', '/chemin/v.mp4') === 'à [2:05]', 'fichier local : marqueur nu');
  check(textAround([{ start: 0, end: 10, text: 'a' }, { start: 100, end: 110, text: 'b' }], 105, 20, 100) === 'b', 'textAround : passage autour d’un instant');
  check(relFromFiche(join('x', 'v'), join('x', 'v', 'images', 'f.jpg')) === 'images/f.jpg', 'chemin relatif de l’image (séparateurs /)');
}

// ---------- Sous-titres ----------

function testSubtitles(check: Check): void {
  const vtt = [
    'WEBVTT',
    'Kind: captions',
    'Language: fr',
    '',
    '00:00:01.000 --> 00:00:03.000 align:start position:0%',
    'bonjour à tous',
    "aujourd'hui<00:00:02.000><c> on</c><c> parle</c>",
    '',
    '00:00:03.000 --> 00:00:03.010 align:start position:0%',
    'bonjour à tous',
    "aujourd'hui on parle",
    '',
    '00:00:03.010 --> 00:00:05.000 align:start position:0%',
    "aujourd'hui on parle",
    'de<00:00:04.000><c> cuisine</c>',
    '',
    '00:00:05.000 --> 00:00:05.010',
    'de cuisine',
    '',
    '00:00:05.010 --> 00:00:07.000',
    'de cuisine',
    'et de p&acirc;tisserie &amp; plus',
    '',
    '00:00:07.000 --> 00:00:09.000',
    '[Musique]',
    '',
    '00:00:40.000 --> 00:00:42.000',
    'seconde partie',
    '',
  ].join('\r\n');
  const cues = parseVtt(vtt);
  check(cues.length === 7 && cues[0].text === "bonjour à tous\naujourd'hui on parle", `parseVtt : balises retirées, lignes gardées (${cues.length} repères)`);
  const clean = dedupeRolling(cues);
  check(clean.length === 4, `dedupeRolling : doublons « roulants » retirés (${clean.length} repères)`);
  check(clean[0].text === "bonjour à tous aujourd'hui on parle" && clean[1].text === 'de cuisine' && clean[2].text.startsWith('et de p'), 'dedupeRolling : seules les lignes nouvelles restent');
  check(!clean.some((c) => /Musique/.test(c.text)), 'dedupeRolling : [Musique] supprimé');
  check(clean[2].text.includes('& plus'), 'entités HTML décodées');
  const paras = buildParagraphs(clean);
  check(paras.length === 2 && paras[0].start === 1 && paras[1].start === 40, `buildParagraphs : paragraphes de ~30 s (${paras.length})`);
  const viaAuto = subtitlesToParagraphs(vtt, 'vtt', true);
  check(viaAuto.length === 2 && viaAuto[0].text.split('cuisine').length === 2, 'subtitlesToParagraphs (auto) : « cuisine » n’apparaît qu’une fois');

  const srv3 = '<?xml version="1.0"?><timedtext><body><p t="1000" d="2000"><s>bon</s><s>jour</s></p><p t="4000" d="1000">salut &amp; merci</p><p t="9000" d="500"> </p></body></timedtext>';
  const sc = parseSrv3(srv3);
  check(sc.length === 2 && sc[0].text === 'bonjour' && sc[0].start === 1 && sc[1].text === 'salut & merci', 'parseSrv3');
  check(subtitlesToParagraphs(srv3, 'srv3', false).length === 1, 'subtitlesToParagraphs (srv3, manuel)');

  const ch = (subtitles: string[], autoCaptions: string[], language: string | null) => chooseSubtitle({ subtitles, autoCaptions, language });
  check(JSON.stringify(ch(['de', 'en'], ['fr-orig'], 'fr')) === JSON.stringify({ lang: 'en', auto: false }), 'chooseSubtitle : manuel avant automatique (fr, en)');
  check(JSON.stringify(ch(['live_chat'], ['en', 'fr', 'fr-orig'], 'fr')) === JSON.stringify({ lang: 'fr-orig', auto: true }), 'chooseSubtitle : piste automatique d’origine (-orig), live_chat ignoré');
  check(JSON.stringify(ch([], ['de', 'en'], null)) === JSON.stringify({ lang: 'en', auto: true }), 'chooseSubtitle : automatique en/fr à défaut');
  check(ch([], [], 'fr') === null && ch(['live_chat'], [], null) === null, 'chooseSubtitle : aucun sous-titre → null (Whisper)');
  check(ch(['pt-BR'], [], 'pt')?.lang === 'pt-BR', 'chooseSubtitle : variante régionale choisie');
}

// ---------- Images clés ----------

function testFrames(check: Check): void {
  check(frameCap(0) === 6 && frameCap(60) === 7 && frameCap(300) === 11 && frameCap(100000) === 24, 'frameCap : 6 à 24 selon la durée');
  check(Math.abs(frameMinGap(300, 11) - 300 / 33) < 1e-9 && frameMinGap(10, 6) === 3, 'frameMinGap : écart minimal');

  const changes = [
    { time: 10, score: 0.9 },
    { time: 12, score: 0.8 },
    { time: 50, score: 0.5 },
    { time: 51, score: 0.45 },
    { time: 100, score: 0.2 },
    { time: 200, score: 0.35 },
  ];
  const picked = pickKeyframes(changes, 300);
  const scenes = picked.filter((p) => p.kind === 'scene').map((p) => p.time);
  check(JSON.stringify(scenes) === JSON.stringify([10, 50, 200]), `pickKeyframes : seuil (0,2 écarté) et écart minimal (12 et 51 écartés) → ${scenes.join(', ')}`);
  check(picked.length === 4 && picked.some((p) => p.kind === 'regular'), 'pickKeyframes : complété par une image régulière (tête parlante)');
  check(picked.every((p, i) => i === 0 || p.time >= picked[i - 1].time), 'pickKeyframes : triées par instant');

  const many = Array.from({ length: 40 }, (_, i) => ({ time: 20 + i * 25, score: 0.5 + (i % 5) / 20 }));
  const capped = pickKeyframes(many, 1200, 8);
  const gap = frameMinGap(1200, 8);
  check(capped.length === 8, `pickKeyframes : plafond respecté (${capped.length}/8)`);
  check(capped.every((a, i) => capped.every((b, j) => i === j || Math.abs(a.time - b.time) >= gap)), 'pickKeyframes : jamais deux images plus proches que l’écart minimal');
  const flat = pickKeyframes([{ time: 10, score: 0.1 }], 100);
  check(flat.length === 3 && flat.every((p) => p.kind === 'regular'), 'pickKeyframes : sans scène franche, images régulières');
  check(pickKeyframes([{ time: 500, score: 0.9 }], 100).every((p) => p.time <= 100), 'pickKeyframes : changement hors durée ignoré');

  const out = ['[Parsed_metadata_1 @ 000001] frame:0    pts:12345   pts_time:12.345', 'lavfi.scene_score=0.512345', 'frame:1    pts:20500   pts_time:20.5', 'lavfi.scene_score=0.31', 'bruit', ''].join('\r\n');
  const sc = parseSceneOutput(out);
  check(sc.length === 2 && sc[0].time === 12.345 && sc[0].score === 0.512345 && sc[1].time === 20.5, 'parseSceneOutput');
  check(frameFileName(0, 125.7) === 'images/f01-t0125.jpg', 'frameFileName');
}

// ---------- Découpage map-reduce ----------

function testSplitting(check: Check): void {
  const paras: Paragraph[] = Array.from({ length: 10 }, (_, i) => ({ start: i * 30, end: i * 30 + 29, text: 'x'.repeat(100) }));
  const chunks = splitForMapReduce(paras, 350);
  check(chunks.length === 4 && chunks.every((c) => c.text.length <= 350), `splitForMapReduce : morceaux bornés (${chunks.map((c) => c.text.length).join(', ')})`);
  check(chunks[1].start === 90 && chunks[0].text.split('\n').length === 3, 'splitForMapReduce : début de morceau = début de paragraphe');
  check(chunks.reduce((n, c) => n + c.text.split('\n').length, 0) === 10, 'splitForMapReduce : aucun paragraphe perdu');
  check(splitForMapReduce([], 100).length === 0, 'splitForMapReduce : transcription vide');

  const huge = splitForMapReduce([{ start: 0, end: 100, text: 'y'.repeat(1000) }], 300);
  const total = huge.reduce((n, c) => n + c.text.replace(/\[[\d:]+\] /g, '').length, 0);
  check(huge.length === 4 && huge.every((c) => c.text.length <= 300) && total === 1000, `splitForMapReduce : paragraphe énorme coupé sans perte (${huge.length} morceaux)`);
  check(huge.every((c, i) => i === 0 || c.start > huge[i - 1].start), 'splitForMapReduce : horodatages croissants dans un paragraphe coupé');

  const notes = Array.from({ length: 5 }, () => 'n'.repeat(100));
  const groups = groupNotes(notes, 250);
  check(groups.length === 3 && groups.every((g) => g.length <= 250), `groupNotes : lots bornés (${groups.map((g) => g.length).join(', ')})`);
  check(groupNotes([], 250).length === 0, 'groupNotes : vide');
}

// ---------- Texte de la fiche ----------

function testFicheText(check: Check): void {
  const e1 = extractImageChoice('Texte\nIMAGES: 1, 3\n');
  check(e1.md === 'Texte' && JSON.stringify(e1.picks) === '[1,3]', 'extractImageChoice : IMAGES: 1, 3');
  check(JSON.stringify(extractImageChoice('Texte\nIMAGES : aucune').picks) === '[]', 'extractImageChoice : aucune');
  check(JSON.stringify(extractImageChoice('Texte\n**IMAGES :** 2').picks) === '[2]', 'extractImageChoice : gras Markdown');
  check(extractImageChoice('Texte seul').picks === null, 'extractImageChoice : ligne absente → null');

  const frames: FrameInfo[] = Array.from({ length: 8 }, (_, i) => ({ file: `images/f${i}.jpg`, time: i * 100, kind: 'scene' as const }));
  check(JSON.stringify(selectImages(frames, [3, 1, 99, 3], '', true).map((f) => f.time)) === '[0,200]', 'selectImages : choix du modèle (doublons et hors liste écartés, triés)');
  check(JSON.stringify(selectImages(frames, null, 'voir [3:05] ici', true).map((f) => f.time)) === '[200]', 'selectImages : à défaut, image proche d’un horodatage cité');
  check(selectImages(frames, null, '', false).length === 4, 'selectImages : sans demande, images réparties');
  check(selectImages(frames, [], 'rien', false).length === 0, 'selectImages : « aucune » sans demande respecté');

  const md = `# T\n\n## Réponse\nLe texte [1:00](https://www.youtube.com/watch?v=${ID}&t=60s) fin.\n\n## Autre\nplus`;
  check(extractSummary(md) === 'Le texte [1:00] fin.', 'extractSummary : première section, liens allégés');
  const long = `## Résumé\n${'Une phrase assez longue pour remplir. '.repeat(120)}`;
  const s = extractSummary(long);
  check(s.length <= SUMMARY_MAX_CHARS + 4 && s.endsWith('[…]'), `extractSummary : tronqué (${s.length} car.)`);
  check(extractSummary('# Titre\ncorps sans section') === 'corps sans section', 'extractSummary : sans section');

  const r: VideoResult = {
    id: ID,
    title: 'Ma vidéo',
    channel: 'Chaîne',
    source: YT,
    duration: 125,
    demande: 'le prix',
    ficheDir: resolve('/x/videos', ID),
    fichePath: resolve('/x/videos', ID, 'fiche.md'),
    transcriptionPath: resolve('/x/videos', ID, 'transcription.md'),
    markdown: '# Ma vidéo\n\ntexte\n\n![image à 0:10](images/f01-t0010.jpg)\n\nsuite\n',
    summary: 'Le prix est de 10 euros.',
    images: [{ path: resolve('/x/videos', ID, 'images', 'f01-t0010.jpg'), time: 10, description: `${'d'.repeat(300)}` }],
    warnings: ['pas de modèle vision'],
    cached: false,
  };
  const tr = formatToolResult(r);
  check(tr.includes(r.fichePath) && tr.includes(r.transcriptionPath) && tr.includes(r.images[0].path) && isAbsolute(r.fichePath), 'formatToolResult : chemins ABSOLUS de la fiche, de la transcription et des images');
  check(tr.includes('Le prix est de 10 euros.') && tr.includes('Attention : pas de modèle vision') && tr.includes('Demande : le prix'), 'formatToolResult : résumé, avertissement, demande');
  check(tr.length < 1500 && !tr.includes('d'.repeat(200)), `formatToolResult : léger (${tr.length} car.), descriptions tronquées`);
  const chat = formatChatFiche(r);
  check(!/!\[/.test(chat) && chat.includes('suite') && chat.includes(`Fiche enregistrée : ${r.fichePath}`), 'formatChatFiche : images jointes à part, chemins en pied');
  check(/privée/.test(mapYtdlpError('ERROR: [youtube] abc: Private video. Sign in if you’ve been granted access')), 'mapYtdlpError : vidéo privée');
  check(/indisponible/.test(mapYtdlpError('ERROR: [youtube] abc: Video unavailable')), 'mapYtdlpError : vidéo indisponible');
  check(/Internet/.test(mapYtdlpError('ERROR: Unable to download webpage: getaddrinfo failed')), 'mapYtdlpError : réseau');
  check(/yt-dlp a échoué : machin truc/.test(mapYtdlpError('ERROR: [youtube] abc: machin truc')), 'mapYtdlpError : message inconnu repris');
}

// ---------- Clés de cache ----------

function testCache(check: Check): void {
  check(questionKey('  Quel  PRIX ? ') === questionKey('quel prix ?') && questionKey('a') !== questionKey('b'), 'questionKey : insensible à la casse et aux espaces');
  check(questionKey(undefined) === '' && questionKey('   ') === '', 'questionKey : sans demande = clé vide');
  check(ficheName(undefined, true) === 'fiche.md' && ficheName('', false) === 'fiche-sans-images.md', 'ficheName : résumé général');
  check(/^fiche-[0-9a-f]{10}\.md$/.test(ficheName('prix', true)) && /^fiche-[0-9a-f]{10}-sans-images\.md$/.test(ficheName('prix', false)), 'ficheName : une fiche par demande et par choix d’images');
}

// ---------- Outils (yt-dlp, ffmpeg) ----------

function testTools(check: Check, root: string): void {
  check(toolPlatform('win32', 'x64') === 'win32-x64' && toolPlatform('win32', 'arm64') === 'win32-x64', 'toolPlatform : Windows');
  check(toolPlatform('darwin', 'arm64') === 'darwin-arm64' && toolPlatform('darwin', 'x64') === 'darwin-x64', 'toolPlatform : macOS Apple Silicon et Intel');
  check(toolPlatform('linux', 'x64') === null, 'toolPlatform : Linux non pris en charge');
  check(isAllowedToolUrl('https://github.com/yt-dlp/yt-dlp/releases/download/1/yt-dlp.exe') && isAllowedToolUrl('https://objects.githubusercontent.com/x'), 'isAllowedToolUrl : GitHub accepté');
  check(!isAllowedToolUrl('http://github.com/x') && !isAllowedToolUrl('https://github.com.evil.org/x') && !isAllowedToolUrl('https://evilgithubusercontent.com/x') && !isAllowedToolUrl('https://u:p@github.com/x') && !isAllowedToolUrl('nimporte'), 'isAllowedToolUrl : http, faux domaines et identifiants refusés');
  let assetsOk = true;
  for (const tool of Object.values(TOOL_ASSETS)) {
    for (const a of Object.values(tool)) assetsOk &&= isAllowedToolUrl(a.url) && /^[0-9a-f]{64}$/.test(a.sha256) && a.size > 0 && a.disk >= a.size;
  }
  check(assetsOk, 'TOOL_ASSETS : adresses GitHub, SHA-256 présents, tailles cohérentes');
  check(['win32-x64', 'darwin-arm64', 'darwin-x64'].every((k) => !!TOOL_ASSETS['yt-dlp'][k] && !!TOOL_ASSETS.ffmpeg[k]), 'TOOL_ASSETS : Windows et macOS couverts');

  const fake = (p: string) => /[\\/]bin[\\/]yt-dlp(\.exe)?$/.test(p);
  const w = findExecutable('yt-dlp', 'X:\\a;X:\\bin', 'win32', fake);
  check(!!w && /yt-dlp\.exe$/.test(w), 'findExecutable : PATH Windows (.exe)');
  const m = findExecutable('yt-dlp', '/a:/b/bin', 'darwin', fake);
  check(!!m && /yt-dlp$/.test(m), 'findExecutable : PATH macOS');
  check(findExecutable('ffmpeg', 'X:\\a', 'win32', fake) === null, 'findExecutable : introuvable → null');

  const tdir = join(root, 'tools', 'video');
  const onPath = new Set<string>();
  const tools = new VideoTools(tdir, undefined, (b) => (onPath.has(b) ? `/pc/${b}` : null));
  const s0 = tools.status();
  check(!tools.ready() && s0.ytdlp.path === null && s0.ffmpeg.path === null && s0.diskBytes === 0, 'VideoTools : rien d’installé au départ');
  if (toolPlatform()) check(s0.supported && s0.missingBytes === TOOL_ASSETS['yt-dlp'][toolPlatform()!].size + TOOL_ASSETS.ffmpeg[toolPlatform()!].size, 'VideoTools : taille à télécharger annoncée');
  mkdirSync(tdir, { recursive: true });
  writeFileSync(join(tdir, exeName('yt-dlp')), 'x');
  const s1 = tools.status();
  check(s1.ytdlp.source === 'hub' && s1.ffmpeg.path === null && s1.diskBytes === 1 && !tools.ready(), 'VideoTools : yt-dlp du hub détecté, ffmpeg manquant');
  onPath.add('ffmpeg');
  onPath.add('yt-dlp');
  check(tools.locate('ffmpeg').source === 'path' && tools.locate('yt-dlp').source === 'path' && tools.ready() && tools.status().missingBytes === 0, 'VideoTools : le programme du PATH est utilisé en priorité');
}

// ---------- Analyse : cache ----------

async function testAnalyzerCache(check: Check, root: string): Promise<void> {
  const vdir = join(root, 'videos');
  const dir = join(vdir, ID);
  mkdirSync(join(dir, 'images'), { recursive: true });
  const meta: VideoMeta = { id: ID, source: YT, local: false, title: 'Ma vidéo', channel: 'Chaîne', duration: 125, description: '', chapters: [], subtitles: [], autoCaptions: [], language: 'fr' };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
  writeFileSync(join(dir, 'fiche.md'), '# Ma vidéo\n\n## Résumé\nTexte.\n');
  writeFileSync(join(dir, 'fiche.md.json'), JSON.stringify({ summary: 'Texte.', images: ['images/f01-t0010.jpg'], warnings: [] }));
  writeFileSync(join(dir, 'transcription.md'), '# Transcription\n');
  writeFileSync(join(dir, 'frames.json'), JSON.stringify({ items: [{ file: 'images/f01-t0010.jpg', time: 10, kind: 'scene', description: 'Un schéma' }] }));
  writeFileSync(join(dir, 'images', 'f01-t0010.jpg'), 'jpg');

  let touched = 0;
  const host: VideoHost = {
    tools: new VideoTools(join(root, 'tools-absents'), undefined, () => null),
    dir: vdir,
    ollamaUrl: () => 'http://127.0.0.1:9',
    visionModel: async () => (touched++, null),
    writerModel: async () => (touched++, null),
    whisperReady: () => false,
    transcribe: async () => (touched++, []),
  };
  const analyzer = new VideoAnalyzer(host);
  const ac = new AbortController();
  const progress: string[] = [];
  const r1 = await analyzer.analyze(`https://youtu.be/${ID}?t=30`, {}, ac.signal, (p) => progress.push(p.stage));
  check(r1.cached && r1.summary === 'Texte.' && r1.fichePath === join(dir, 'fiche.md') && r1.images.length === 1 && r1.images[0].path === join(dir, 'images', 'f01-t0010.jpg'), 'cache : fiche reprise sans calcul (autre forme du même lien)');
  check(touched === 0 && progress.length === 0, 'cache : ni Ollama, ni Whisper, ni outils sollicités');
  check(r1.images[0].description === 'Un schéma', 'cache : description de l’image conservée');

  const msg = await failure(analyzer.analyze(YT, { demande: 'une autre question' }, ac.signal));
  check(!!msg && /ne sont pas installés/.test(msg), 'nouvelle question sans outils installés → message clair en français');
  check(/Lien refusé/.test((await failure(analyzer.analyze('https://exemple.org/v.mp4', {}, ac.signal))) ?? ''), 'lien refusé → erreur claire');
}

// ---------- Pont vers Whisper ----------

async function testWhisperBridge(check: Check): Promise<void> {
  const sent: { id: string; len: number }[] = [];
  const bridge = new WhisperBridge((id, pcm) => sent.push({ id, len: pcm.byteLength }));
  const ac = new AbortController();
  const p = bridge.request(Buffer.alloc(8), ac.signal);
  check(sent.length === 1 && sent[0].len === 8, 'WhisperBridge : audio envoyé à l’interface');
  bridge.done(sent[0].id, [{ start: 1, end: 2, text: 'a' }, { start: Number.NaN, end: 3, text: 'x' }, { start: 4, end: 5, text: 'b' }]);
  const segs = await p;
  check(segs.length === 2 && segs[0].text === 'a' && segs[1].start === 4, 'WhisperBridge : réponse reçue, segments invalides écartés');
  bridge.done('inconnu', []);

  const p2 = bridge.request(Buffer.alloc(8), ac.signal);
  bridge.done(sent[1].id, null, 'Modèle absent');
  check((await failure(p2)) === 'Modèle absent', 'WhisperBridge : erreur de l’interface transmise');

  const ac2 = new AbortController();
  const p3 = bridge.request(Buffer.alloc(8), ac2.signal);
  ac2.abort();
  check(/annulée/.test((await failure(p3)) ?? ''), 'WhisperBridge : annulation');
  check(/annulée/.test((await failure(bridge.request(Buffer.alloc(8), ac2.signal))) ?? ''), 'WhisperBridge : signal déjà annulé');
  check(/pas répondu/.test((await failure(bridge.request(Buffer.alloc(8), ac.signal, 30))) ?? ''), 'WhisperBridge : délai dépassé');
  check((HUB_METHODS as readonly string[]).includes('transcribeDone'), 'transcribeDone déclarée dans HUB_METHODS');
}

// ---------- Outil MCP analyser_video ----------

async function testMcp(check: Check): Promise<void> {
  const calls: { url: string; demande: string | undefined; images: boolean; parent: string }[] = [];
  let started = false;
  let aborted = false;
  const server = new McpServer({
    listAgents: async () => [],
    delegate: async () => ({ ok: false, text: 'non' }) as never,
    searchNotes: async () => '',
    analyzeVideo: (parent, url, demande, images, signal) => {
      calls.push({ url, demande, images, parent });
      if (demande === 'bloque') {
        started = true;
        return new Promise<string>((_res, rej) =>
          signal.addEventListener('abort', () => {
            aborted = true;
            rej(new Error('annulé'));
          }),
        );
      }
      return Promise.resolve('Résumé court\nFiche : /abs/fiche.md');
    },
  });
  await server.start();
  try {
    const token = server.issueToken('tache-video');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, [PARENT_HEADER]: 'tache-video' };
    let id = 0;
    const rpc = async (method: string, params?: object, signal?: AbortSignal) => {
      const res = await fetch(server.url, { method: 'POST', headers, signal, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) });
      return res.json() as Promise<any>;
    };
    check(VIDEO_TOOLS[0] === 'mcp__hub__analyser_video', 'VIDEO_TOOLS : nom complet de l’outil');
    const list = await rpc('tools/list');
    const tool = (list.result?.tools ?? []).find((t: any) => t.name === 'analyser_video');
    check(!!tool && tool.inputSchema?.required?.[0] === 'url_ou_chemin' && !!tool.inputSchema?.properties?.demande && tool.inputSchema?.properties?.images?.type === 'boolean', 'MCP : analyser_video listé avec ses 3 paramètres');
    const ok = await rpc('tools/call', { name: 'analyser_video', arguments: { url_ou_chemin: YT, demande: 'le prix', images: false } });
    check(ok.result?.isError !== true && ok.result?.content?.[0]?.text === 'Résumé court\nFiche : /abs/fiche.md', 'MCP : texte de l’analyse renvoyé tel quel');
    check(calls[0]?.url === YT && calls[0].demande === 'le prix' && calls[0].images === false && calls[0].parent === 'tache-video', 'MCP : paramètres transmis (images=false, tâche appelante)');
    await rpc('tools/call', { name: 'analyser_video', arguments: { url_ou_chemin: YT } });
    check(calls[1]?.images === true && calls[1].demande === undefined, 'MCP : images vraies par défaut, demande facultative');
    const miss = await rpc('tools/call', { name: 'analyser_video', arguments: {} });
    check(miss.result?.isError === true && /url_ou_chemin/.test(miss.result?.content?.[0]?.text ?? ''), 'MCP : lien manquant → erreur');

    const ctl = new AbortController();
    const pending = rpc('tools/call', { name: 'analyser_video', arguments: { url_ou_chemin: YT, demande: 'bloque' } }, ctl.signal).catch(() => null);
    for (let i = 0; i < 100 && !started; i++) await new Promise((r) => setTimeout(r, 20));
    ctl.abort();
    for (let i = 0; i < 100 && !aborted; i++) await new Promise((r) => setTimeout(r, 20));
    await pending;
    check(started && aborted, 'MCP : la coupure de la connexion annule l’analyse en cours');
  } finally {
    server.close();
  }
}
