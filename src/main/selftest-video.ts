// Vérifications HORS LIGNE du module « Vidéo » (aucun réseau, aucune IA, aucun yt-dlp ni ffmpeg lancé) :
// `SELFTEST_ONLY=video npm run selftest`. Appelé aussi par le test complet (selftest.ts).
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { HUB_METHODS } from '../shared/types';
import { McpServer, PARENT_HEADER, VIDEO_TOOLS } from './mcp-server';
import { exeName } from './platform';
import {
  buildParagraphs,
  chooseSubtitle,
  dedupeRolling,
  clipSummary,
  factsKey,
  FRAMES_VERSION,
  hasScreenText,
  loadFacts,
  pickFicheImages,
  pickFrames,
  pickScreens,
  parseSignalStats,
  sweepStep,
  renderFiche,
  screensIn,
  extractSummary,
  formatChatFiche,
  formatTime,
  formatToolResult,
  frameCap,
  frameFileName,
  frameMinGap,
  ficheName,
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
  subtitlesToParagraphs,
  SUMMARY_MAX_CHARS,
  textAround,
  timeLink,
  VideoAnalyzer,
  WhisperBridge,
  youtubeId,
  type FactsFile,
  type FrameInfo,
  type Paragraph,
  type VideoHost,
  type VideoMeta,
  type TranscriptData,
  type VideoResult,
} from './video';
import {
  assembleFiche,
  boostedImportance,
  chunkForFacts,
  chunkText,
  CHUNK_MAX_CHARS,
  dedupeFacts,
  EXTRACT_SYSTEM,
  extractPrompt,
  type Fact,
  FACTS_SCHEMA,
  FACTS_VERSION,
  factLine,
  fallbackParts,
  fallbackQueries,
  FICHE_VERSION,
  finalizeParts,
  fitFacts,
  groundProject,
  mergeNoteHits,
  MAX_OTHER_POINTS,
  MIN_IMPORTANCE,
  minImportanceOf,
  NO_PROJECT_LINK,
  otherPoints,
  type NoteHit,
  notesQueriesPrompt,
  parseFacts,
  parseQueries,
  parseSynthesis,
  projectPrompt,
  screenCueScore,
  selectFacts,
  splitFigures,
  SYNTH_SYSTEM,
  synthesisPrompt,
  type SynthesisParts,
  toolSummary,
  ungroundedNumbers,
  unionFacts,
} from './video-facts';
import {
  cleanFactText,
  dedupeBullets,
  filterActions,
  fixTimestamps,
  parseNumber,
  parseScreenTables,
  renderScreenTable,
  sameFigure,
  repairScreenText,
  sanitizeComparisons,
  startsWithInfinitive,
  stripInventedCurrency,
  stripUnsupportedCause,
  titleClaimLine,
  uncoveredFacts,
  verifyComparison,
} from './video-checks';
import { testVideoClaude } from './selftest-video-claude';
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
    testFacts(check, root);
    testChecks(check);
    testFicheText(check);
    testCache(check);
    testTools(check, root);
    await testAnalyzerCache(check, root);
    await testPipeline(check, root);
    await testVideoClaude(check, root);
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
  const c3 = parseVideoCommand(`/video ${YT} haiku quels conseils pour la pub ?`);
  check(c3?.input === YT && c3.methode === 'haiku' && c3.demande === 'quels conseils pour la pub ?', '/video lien haiku + demande');
  const c4 = parseVideoCommand(`/analyse ${YT} LLM`);
  check(c4?.input === YT && c4.methode === 'local' && c4.demande === '', '/analyse lien LLM (alias, majuscules)');
  const c5 = parseVideoCommand(`/video haiku ${YT} résume`);
  check(c5?.input === YT && c5.methode === 'haiku' && c5.demande === 'résume', '/video haiku avant le lien');
  const c6 = parseVideoCommand(`/video ${YT} local`);
  check(c6?.methode === 'local' && parseVideoCommand(`/video ${YT} explique le modèle llm`)?.methode === undefined, 'méthode seulement juste après le lien');
  check(parseVideoCommand(`/video ${YT} de quoi ça parle ?`)?.methode === undefined, 'sans méthode : réglage par défaut');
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

// ---------- Passe 1 : découpage, faits, filtre, doublons ----------

const para = (start: number, text: string, len = 29): Paragraph => ({ start, end: start + len, text });

function testFacts(check: Check, root: string): void {
  // Découpage en morceaux de 3 à 5 min
  const long: Paragraph[] = Array.from({ length: 48 }, (_, i) => para(i * 30, `phrase numéro ${i} du discours `.repeat(8)));
  const ch = chunkForFacts(long, [], 1440);
  const spans = ch.map((c) => Math.round(c.end - c.start));
  check(ch.length === 8 && spans.every((s) => s >= 120 && s <= 190), `chunkForFacts : 24 min → morceaux de 2 à 3 min (${spans.join(', ')} s)`);
  check(ch.reduce((n, c) => n + c.paragraphs.length, 0) === 48 && ch.every((c, i) => i === 0 || c.start > ch[i - 1].start), 'chunkForFacts : aucun paragraphe perdu ni répété, ordre conservé');
  check(ch.every((c, i) => i === 0 || (c.lead && c.lead.t < c.start)), 'chunkForFacts : la fin du morceau précédent sert de contexte');
  const short = chunkForFacts(long.slice(0, 4), [], 120);
  check(short.length === 1 && short[0].start === 0, 'chunkForFacts : vidéo courte → un seul morceau');
  check(chunkForFacts([], [], 100).length === 0, 'chunkForFacts : transcription vide');
  const p645 = Array.from({ length: 21 }, (_, i) => para(i * 30, 'mot '.repeat(60)));
  check(chunkForFacts(p645, [], 645).length === 4, 'chunkForFacts : 10 min 45 → 4 morceaux');
  const dense = Array.from({ length: 10 }, (_, i) => para(i * 30, 'x'.repeat(4000)));
  check(chunkForFacts(dense, [], 300).every((c) => chunkText(c).length <= CHUNK_MAX_CHARS + 4100), 'chunkForFacts : une parole très dense est coupée plus tôt (taille bornée)');

  const para800 = Array.from({ length: 27 }, (_, i) => para(i * 30, 'mot '.repeat(40)));
  const byChap = chunkForFacts(para800, [{ start: 0, title: 'Intro' }, { start: 90, title: 'Concept' }, { start: 400, title: 'Pub' }, { start: 700, title: 'Fin' }], 800);
  check(byChap.length === 6 && byChap.map((c) => c.title).join('|') === 'Intro|Concept (1/2)|Concept (2/2)|Pub (1/2)|Pub (2/2)|Fin' && byChap[1].start === 90 && byChap[3].start === 420, `chunkForFacts : un morceau par chapitre YouTube, coupé au-delà de 3 min (${byChap.map((c) => `${c.title}@${c.start}`).join(', ')})`);
  const merged = chunkForFacts(para800, [{ start: 0, title: 'A' }, { start: 30, title: 'Court' }, { start: 300, title: 'B' }], 800);
  check(merged.length >= 2 && /^A \+ Court/.test(merged[0].title ?? ''), 'chunkForFacts : un chapitre de moins d’une minute est rattaché au suivant');
  const bigChap = chunkForFacts(Array.from({ length: 60 }, (_, i) => para(i * 30, 'mot '.repeat(30))), [{ start: 0, title: 'Long' }, { start: 1500, title: 'Suite' }], 1800);
  check(bigChap.filter((c) => /^Long/.test(c.title ?? '')).length >= 5, 'chunkForFacts : un chapitre de 25 min est coupé en morceaux de 2 à 3 min');

  // Lecture des faits (JSON valide, entouré, tronqué, malformé)
  const good = JSON.stringify({ faits: [{ t: '1:05', type: 'chiffre', fait: 'Le taux de rétention J1 est de 8,4 %', valeurs: ['8,4 %'], importance: 5 }, { t: '2:10', type: 'Conseils', fait: 'Régler le budget à 8 crédits par jour', valeurs: ['8 crédits par jour'], importance: 4 }] });
  const win = { start: 60, end: 240 };
  const g1 = parseFacts(good, win);
  check(g1.facts.length === 2 && !g1.partial && g1.facts[0].sec === 65 && g1.facts[0].t === '1:05' && g1.facts[1].type === 'conseil', 'parseFacts : JSON valide (type approximatif normalisé)');
  const g2 = parseFacts('<think>je réfléchis {"faits":[]}</think>\n```json\n' + good + '\n```', win);
  check(g2.facts.length === 2 && !g2.partial, 'parseFacts : réflexion <think> et clôture ```json ignorées');
  check(parseFacts(JSON.stringify([{ t: '1:10', type: 'reglage', fait: 'Cocher la case budget', valeurs: [], importance: 3 }]), win).facts.length === 1, 'parseFacts : tableau nu accepté');
  const cutText = good.slice(0, good.indexOf('"Régler') + 8);
  const g3 = parseFacts(cutText, win);
  check(g3.partial && g3.facts.length === 1 && g3.facts[0].valeurs[0] === '8,4 %', 'parseFacts : JSON tronqué → faits complets récupérés, partiel signalé');
  const g4 = parseFacts('{"faits":[{"t":"1:20","type":"chiffre","fait":"Le CPM est de 4 Robux","valeurs":["4 Robux"],"importance":4},{"t":"1:30","type":"chiffre","fait":"Revenu de 13 483 Robux","valeurs":["13 483 Robux"],"importance":5},]}', win);
  check(g4.facts.length === 2 && g4.partial, 'parseFacts : virgule en trop (JSON malformé) → faits récupérés');
  const g5 = parseFacts(JSON.stringify({ faits: [{ t: '9:99', type: 'x', fait: 'Fait sans heure valable ici', valeurs: 'aucune', importance: 9 }, { t: '1:00', type: 'conseil', fait: 'ok', valeurs: [], importance: 3 }, { t: '1:00', type: 'conseil', fait: 'Importance nulle', valeurs: [], importance: 0 }] }), win);
  check(g5.facts.length === 2 && g5.facts[0].sec === 60 && g5.facts[0].importance === 5 && g5.facts[0].valeurs.length === 0 && g5.facts[1].importance === 1, 'parseFacts : heure hors du morceau → début du morceau, importance bornée 1–5, fait trop court écarté');
  const g6 = parseFacts('Désolé, je ne peux pas répondre.', win);
  check(g6.facts.length === 0 && g6.partial, 'parseFacts : texte sans JSON → aucun fait');
  check(parseFacts('{"faits":[]}', win).facts.length === 0 && !parseFacts('{"faits":[]}', win).partial, 'parseFacts : liste vide valide');
  check(JSON.stringify(FACTS_SCHEMA).includes('importance') && JSON.stringify(FACTS_SCHEMA).includes('reglage'), 'FACTS_SCHEMA : champs et types imposés');

  // Filtre d'importance et doublons
  const f = (t: string, fait: string, valeurs: string[], importance: number, type: Fact['type'] = 'chiffre'): Fact => ({ t, sec: parseTimestamp(t), type, fait, valeurs, importance });
  const set = [
    f('0:10', 'Merci de vous abonner à la chaîne', [], 1, 'anecdote'),
    f('1:05', 'Le CPM moyen est de 4 Robux par clic', ['4 Robux'], 4),
    f('1:12', 'CPM moyen de 4 Robux par clic', ['4 R$'], 5),
    f('2:00', 'Retention day 1 at 8.4%', ['8.4%'], 3),
    f('2:05', 'Retention day 1 : 8.4% (écran)', ['8.4%', '35%'], 3),
    f('3:00', 'Anecdote sans valeur sur le chat', [], 2, 'anecdote'),
    f('4:00', 'Fixer le budget à 8 crédits par jour', ['8 crédits'], 4, 'reglage'),
  ];
  const kept = selectFacts(set);
  check(kept.length === 3 && kept.every((x) => x.importance >= MIN_IMPORTANCE), `selectFacts : importance ≥ 3 et sans doublon (${kept.map((x) => x.t).join(', ')})`);
  const cpm = kept.find((x) => x.fait.includes('CPM'));
  check(cpm?.importance === 5 && cpm.valeurs.includes('4 Robux') && cpm.valeurs.includes('4 R$'), 'dedupeFacts : le plus important gardé, valeurs réunies');
  const ret = kept.find((x) => /8\.4/.test(x.fait));
  check(!!ret && ret.valeurs.includes('35%'), 'dedupeFacts : même chiffre dit puis lu à l’écran → un seul fait');
  check(dedupeFacts([f('1:00', 'Un fait', [], 3), f('9:00', 'Tout autre sujet complètement différent ici', [], 3)]).length === 2, 'dedupeFacts : deux faits différents restent distincts');
  const many = Array.from({ length: 40 }, (_, i) => f(formatTime(i * 10), `Fait numéro ${i} avec un texte assez long pour compter ${'x'.repeat(30)}`, [`${i}`], (i % 3) + 3));
  const fit = fitFacts(many, 1200);
  check(fit.dropped > 0 && fit.facts.length + fit.dropped === 40 && fit.facts.reduce((n, x) => n + factLine(x).length + 1, 0) <= 1200 && fit.facts.every((x, i) => i === 0 || x.sec > fit.facts[i - 1].sec), `fitFacts : tient dans le budget, moins importants retirés d’abord (${fit.dropped} retirés)`);
  check(Math.min(...fit.facts.map((x) => x.importance)) >= Math.min(...many.filter((x) => !fit.facts.includes(x)).map((x) => x.importance)), 'fitFacts : les faits retirés sont les moins importants');
  check(fitFacts(many, 1e9).dropped === 0, 'fitFacts : rien retiré si tout tient');

  // Prompt de la passe 1 : horodatages, écran, consignes
  const chunk = ch[1];
  const pr = extractPrompt({ title: 'Titre', channel: 'Chaîne', duration: 1440 }, chunk, [{ time: chunk.start + 20, text: 'Type : tableau\nTexte : Retention 8,4 %' }]);
  check(pr.includes(`[${formatTime(chunk.start)}]`) && pr.includes('ÉCRAN') && pr.includes('Retention 8,4 %') && pr.includes('importance'), 'extractPrompt : texte horodaté, texte lu à l’écran et consignes');
  check(/TEL QUEL|tel quel/.test(EXTRACT_SYSTEM) && /EXPLOITABLES/.test(EXTRACT_SYSTEM) && /Phrases génériques interdites/.test(SYNTH_SYSTEM) && /non précisé/.test(SYNTH_SYSTEM), 'consignes système : exploitable, valeurs telles quelles, génériques interdites, « non précisé »');
  const sp = synthesisPrompt({ meta: { title: 'T', channel: 'C', duration: 100, description: 'Sponsor : Meshy' }, facts: kept, demande: 'est-ce utile ?' });
  check(sp.includes('Prudence') && sp.includes('Actions par étape') && sp.includes('Réponse à ta demande') && sp.includes('Meshy') && sp.includes('est-ce utile ?'), 'synthesisPrompt : sections imposées, description (sponsor) et demande');
  check(synthesisPrompt({ meta: { title: 'How I Made $10M Robux', channel: 'C', duration: 100, description: '' }, facts: kept, titleClaim: true }).includes('AUCUNE puce sur le titre') && !sp.includes('AUCUNE puce sur le titre'), 'synthesisPrompt : le titre est laissé au code seulement quand il mêle monnaie réelle et monnaie de jeu');
  check(!synthesisPrompt({ meta: { title: 'T', channel: '', duration: 100, description: '' }, facts: kept }).includes('Réponse à ta demande'), 'synthesisPrompt : pas de section « Réponse » sans demande');
  check(/Couverture : chaque fait d’importance 4 ou 5/.test(sp) && /N’ajoute aucune cause/.test(sp), 'synthesisPrompt : chaque fait important doit figurer, aucune cause inventée');

  // Passe 1 : deux extractions réunies, seuil par type, consignes de compléments
  const known = [f('1:05', 'Le CPM moyen est de 4 Robux par clic', ['4 Robux'], 5)];
  const more = [f('1:06', 'CPM moyen : 4 Robux par clic', ['4 Robux'], 4), f('1:30', 'La partie ne compte que si le joueur reste au moins 5 minutes', ['5 minutes'], 5, 'avertissement'), f('0:40', 'Une mise à jour par semaine', ['1 par semaine'], 4, 'conseil')];
  const un = unionFacts(known, more);
  check(un.added === 2 && un.facts.length === 3 && un.facts.every((x, i) => i === 0 || x.sec >= un.facts[i - 1].sec), `unionFacts : le doublon est écarté, les 2 faits nouveaux sont ajoutés, ordre de la vidéo (${un.facts.map((x) => x.t).join(', ')})`);
  check(unionFacts(known, known).added === 0 && unionFacts(known, []).facts.length === 1 && unionFacts([], known).facts.length === 1, 'unionFacts : relevé identique ou vide → rien d’ajouté');
  check(unionFacts([], [f('1:00', 'Budget de 8 crédits par jour', ['8 crédits'], 4), f('1:02', 'Budget : 8 crédits par jour', ['8 crédits'], 5), f('5:00', 'Retention de 8,4 %', ['8,4 %'], 4)]).facts.length === 2, 'unionFacts : dédoublonne aussi à l’intérieur d’un même relevé');
  const low = [f('1:00', 'Régler la durée à 7 jours', ['7 jours'], 2, 'reglage'), f('2:00', 'Piège : un bouton caché relance la pub', [], 2, 'avertissement'), f('3:00', 'Détail d’outil sans intérêt', ['3'], 2, 'chiffre'), f('4:00', 'Autre détail anodin de méthode', [], 2, 'methode'), f('5:00', 'Un chiffre utile mesuré à l’écran', ['12 %'], 3, 'chiffre')];
  const kl = selectFacts(low);
  check(kl.length === 3 && kl.filter((x) => x.importance === 2).every((x) => x.type === 'reglage' || x.type === 'avertissement'), `selectFacts : seuil par type, réglage et avertissement gardés dès 2 (${kl.map((x) => x.t).join(', ')})`);
  check(minImportanceOf('chiffre') === MIN_IMPORTANCE && minImportanceOf('reglage') === 2 && minImportanceOf('avertissement') === 2 && selectFacts(low, 3).length === 1, 'minImportanceOf : 3 par défaut, 2 pour réglage et avertissement ; un seuil explicite est prioritaire');
  const pc = extractPrompt({ title: 'Titre', channel: 'Chaîne', duration: 1440 }, chunk, [], known);
  check(/Un premier relevé de ce passage existe déjà/.test(pc) && pc.includes('DÉJÀ RELEVÉ (ne pas répéter)') && pc.includes('[1:05] Le CPM moyen est de 4 Robux par clic — 4 Robux') && /Pas plus de 12 faits/.test(pc), 'extractPrompt (compléments) : liste de ce qui est déjà relevé, 12 faits au plus');
  check(/DÉJÀ RELEVÉ : rien/.test(extractPrompt({ title: 'Titre', channel: '', duration: 100 }, chunk, [], [])) && !/DÉJÀ RELEVÉ/.test(pr) && /Pas plus de 24 faits/.test(pr), 'extractPrompt : sans relevé préalable, pas de liste ; 24 faits au plus');
  check(['CONDITIONS', 'FRÉQUENCES', 'MULTIPLICATEURS', 'NOMS propres', 'SOURCES'].every((w) => pr.includes(w) && pc.includes(w)), 'extractPrompt : cinq familles cherchées (conditions, fréquences, multiplicateurs, noms propres, sources)');
  check(!/meshy|bloons|263|admin|youtube?urs?|creator rewards|abus/i.test(`${pr}\n${pc}\n${EXTRACT_SYSTEM}`), 'extractPrompt : aucune consigne propre à une vidéo de test');

  // Couverture : un fait important absent de la fiche est ajouté par le code
  const covFacts = [f('5:00', 'Le coût total est de 35,974 Robux', ['35,974'], 5), f('6:00', 'Une mise à jour par semaine', ['une par semaine'], 5, 'conseil'), f('7:00', 'Une blague', [], 5, 'anecdote'), f('8:00', 'Reste cinq minutes minimum', ['5 minutes'], 3, 'conseil'), f('9:00', 'Budget doublé le lendemain', [], 5, 'conseil'), f('9:30', 'Nombre de faces du modèle : 4500', ['4500'], 5)];
  const covMd = '- [ ] Doubler le budget le lendemain si les résultats sont bons [9:00]\n- Le coût total : 35 974 Robux [5:00]';
  check(uncoveredFacts(covFacts, covMd).map((x) => x.t).join() === '6:00', `uncoveredFacts : seul le fait important absent de la fiche est repéré (${uncoveredFacts(covFacts, covMd).map((x) => x.t).join()})`);
  check(otherPoints(covFacts, covMd) === '- [6:00] Une mise à jour par semaine (une par semaine)\n- [8:00] Reste cinq minutes minimum (5 minutes)' && otherPoints(covFacts.filter((x) => x.t !== '6:00' && x.t !== '8:00'), covMd) === '', 'otherPoints : une ligne par fait manquant (importance 3 en dernier, dans les places restantes), rien quand tout est couvert');
  const topics = ['chocolat', 'bateau', 'montagne', 'violon', 'fenêtre', 'tortue', 'lumière', 'jardin', 'marteau', 'planète', 'cuisine', 'horloge', 'voyage', 'cascade', 'tempête', 'mirroir', 'papillon', 'ordinateur', 'carnet', 'volcan'];
  const manyMissing = [...topics, ...topics.map((w) => w + 'x')].map((w, i) => f(formatTime(60 + i * 40), `${w} ${String.fromCharCode(97 + i)}zeta ${String.fromCharCode(97 + i)}mori`, [], 4 + (i % 2), 'conseil'));
  const om = otherPoints(manyMissing, '').split('\n');
  check(om.length === MAX_OTHER_POINTS && MAX_OTHER_POINTS === 24, `otherPoints : au plus 24 lignes (${om.length} : ${om.slice(0, 3).join(' / ')})`);
  // À la coupe, un conseil important de la fin de la vidéo passe avant les faits moins bien classés du début
  const lateTip = f('10:29', 'Ne jamais manquer les mises à jour hebdomadaires', ['hebdomadaires'], 5, 'conseil');
  const omLate = otherPoints([lateTip, ...manyMissing.map((x) => ({ ...x, importance: 4 }))], '').split('\n');
  check(omLate.length === 24 && omLate.some((l) => l.includes('hebdomadaires')), 'otherPoints : à la coupe, le conseil d’importance 5 de la fin de vidéo est gardé');
  const crowd = otherPoints(['a', 'b', 'c', 'd'].map((w, i) => f(formatTime(60 + i * 5), `${w}zeta ${w}mori ${w}quila ${w}plume`, [], 4, 'conseil')), '').split('\n');
  check(crowd.length === 2, `otherPoints : 2 lignes au plus par fenêtre de 20 s (${crowd.length})`);
  // Une condition chiffrée monte à 4 ; une fourchette de coût n'est pas le doublon d'un chiffre voisin
  check(boostedImportance({ fait: 'Un joueur compte seulement après au moins cinq minutes de jeu.', importance: 3, type: 'chiffre' }) === 4, 'boostedImportance : « au moins cinq minutes » passe à 4');
  check(boostedImportance({ fait: 'Le créateur est content.', importance: 3, type: 'chiffre' }) === 3 && boostedImportance({ fait: 'Au moins cinq blagues.', importance: 3, type: 'anecdote' }) === 3, 'boostedImportance : phrase sans condition ou anecdote inchangée');
  const fig1 = { ...f('5:44', 'Le créateur gagne 100 000 Robux par jour', ['100 000'], 5), etape: 'revenus' as const };
  const fig2 = { ...f('7:17', 'Chaque mise à jour coûte entre 50 000 et 100 000 Robux', ['50 000', '100 000'], 5), etape: 'revenus' as const };
  check(!sameFigure(fig1, fig2) && !sameFigure(fig2, fig1), 'sameFigure : « 50 000 à 100 000 » n’est pas le doublon de « 100 000 par jour » (même étape, minutes d’écart)');
  check(sameFigure(fig1, { ...f('5:50', 'Le jeu rapporte 100 000 Robux chaque jour', ['100 000'], 4), etape: 'revenus' as const }), 'sameFigure : même chiffre dit deux fois reste un doublon');
  const asm = assembleFiche({ facts: covFacts, summary: '- Coût 35,974 Robux [5:00]', actions: covMd, prudence: '- Rien' });
  check(asm.includes('## Autres points repérés dans la vidéo') && asm.indexOf('## Prudence') < asm.indexOf('## Autres points repérés') && asm.indexOf('## Autres points repérés') < asm.indexOf('## Passages sources') && asm.includes('- [6:00] Une mise à jour par semaine'), 'assembleFiche : « Autres points repérés dans la vidéo » entre Prudence et Passages sources');
  check(!assembleFiche({ facts: covFacts.filter((x) => x.t !== '6:00'), summary: '- Coût 35,974 Robux [5:00]', actions: covMd, prudence: '- Rien' }).includes('Autres points repérés'), 'assembleFiche : pas de section « Autres points » quand tout est couvert');

  // Causes non étayées et horodatages décalés
  const causeFacts = [f('4:50', '1 300 joueurs simultanés atteints', ['1,300'], 5), f('3:38', 'Le stand « suivre la mise à jour » a triplé les joueurs', ['x3'], 5, 'methode'), f('9:57', 'Une mise à jour par semaine', [], 5, 'conseil')];
  const c1 = stripUnsupportedCause('- Atteindre 1,300 joueurs simultanés grâce aux mises à jour [4:50]', causeFacts);
  check(c1.removed.length === 1 && c1.text === '- Atteindre 1,300 joueurs simultanés [4:50]', `stripUnsupportedCause : cause sans fait à l’appui retirée (${c1.text})`);
  const c2 = '- Tripler les joueurs grâce au stand de suivi de la mise à jour [3:38]';
  check(stripUnsupportedCause(c2, causeFacts).text === c2 && stripUnsupportedCause(c2, causeFacts).removed.length === 0, 'stripUnsupportedCause : cause reliée par un fait → gardée');
  check(stripUnsupportedCause('- Le pic vient de l’événement [6:45], à cause de l’abus d’admin.', []).removed.length === 1 && stripUnsupportedCause('Texte sans cause [1:00]', causeFacts).text === 'Texte sans cause [1:00]', 'stripUnsupportedCause : « à cause de » traité aussi, texte sans cause inchangé');
  const tsrc = [{ from: 0, to: 60, text: 'intro sans chiffre' }, { from: 93, to: 110, text: 'un autre sujet : 12 minutes' }, { from: 437, to: 469, text: 'Up until release, I spent 35,974 Robux. Every update 50,000 to 100,000 Robux.' }];
  const t1 = fixTimestamps('- Le coût total du jeu est de 35,974 Robux [1:33]', tsrc);
  check(t1.fixed.length === 1 && t1.text === '- Le coût total du jeu est de 35,974 Robux [7:17]', `fixTimestamps : horodatage décalé recalé sur l’endroit où le chiffre est dit (${t1.text})`);
  check(fixTimestamps('- Coût 35,974 Robux [7:20]', tsrc).fixed.length === 0 && fixTimestamps('- Montant 99,999 Robux [1:33]', tsrc).text === '- Montant 99,999 Robux [1:33]' && fixTimestamps('- Sans nombre [1:33]', tsrc).fixed.length === 0, 'fixTimestamps : horodatage juste, nombre introuvable ou ligne sans nombre → inchangés');
  const t2 = fixTimestamps('Oui : 34 jours de développement [1:33], 35,974 Robux de coût [1:33], 12 minutes [1:40].', tsrc);
  check(t2.text === 'Oui : 34 jours de développement [1:33], 35,974 Robux de coût [7:17], 12 minutes [1:40].', `fixTimestamps : chaque horodatage ne vérifie que les nombres qui le précèdent (${t2.text})`);
  const fp = finalizeParts({ summary: '- Atteindre 35,974 Robux grâce aux mises à jour [1:33]' }, { title: 'T', facts: causeFacts, corpus: '35,974 Robux', sources: tsrc });
  check(fp.parts.summary === '- Atteindre 35,974 Robux [7:17]' && fp.notes.length === 2, `finalizeParts : cause retirée et horodatage recalé, avec une note chacun (${fp.parts.summary})`);

  // Images : mots qui annoncent un écran
  check(screenCueScore('and as you can see here the retention is 8.4% and the revenue 13,483 robux').score >= 5, 'screenCueScore : « as you can see » + statistiques + chiffres');
  check(screenCueScore('so yeah anyway that was a really fun day for me').score === 0, 'screenCueScore : phrase sans écran ni chiffre = 0');
  const talk = Array.from({ length: 20 }, (_, i) => para(i * 30, i === 5 ? 'now as you can see here are my stats the retention is 8.4 percent and revenue 13,483 robux' : i === 12 ? 'this is the settings page and the budget is 8 credits' : 'we just talk about nothing special'));
  const pf = pickFrames([], talk, 600, 6);
  const cueFrames = pf.filter((p) => p.kind === 'cue');
  check(cueFrames.length === 2 && cueFrames.some((p) => p.time >= 150 && p.time < 190) && cueFrames.some((p) => p.time >= 360 && p.time < 400), `pickFrames : images choisies là où la voix parle d’un écran (${cueFrames.map((p) => Math.round(p.time)).join(', ')} s)`);
  const gapMin = frameMinGap(600, 6);
  check(pf.every((a, i) => pf.every((b, j) => i === j || Math.abs(a.time - b.time) >= gapMin - 1e-9)) && pf.length <= 6, 'pickFrames : plafond et écart minimal respectés');
  check(pickFrames([], talk.map((p) => para(p.start, 'we just talk')), 600, 6).every((p) => p.kind !== 'cue'), 'pickFrames : sans mot-clé, aucune image « cue »');
  // Balayage des écrans d'interface (saturation faible)
  const stats = 'frame:0 pts:0 pts_time:0\nlavfi.signalstats.YAVG=90.1\nlavfi.signalstats.SATAVG=10.5\nframe:1 pts:5 pts_time:5\nlavfi.signalstats.YAVG=120\nlavfi.signalstats.SATAVG=60.2\nframe:2 pts:10 pts_time:10\nlavfi.signalstats.YAVG=130\nlavfi.signalstats.SATAVG=9\n';
  const ss = parseSignalStats(stats);
  check(ss.length === 3 && ss[0]?.time === 0 && ss[0].sat === 10.5 && ss[1]?.luma === 120 && ss[2]?.time === 10, 'parseSignalStats : un échantillon par image (temps, saturation, luminance)');
  check(parseSignalStats('rien d’utile').length === 0, 'parseSignalStats : sortie vide ou inconnue');
  check(sweepStep(300) === 5 && sweepStep(1200) === 10 && sweepStep(-4) === 5, 'sweepStep : 5 s au mieux, plus large sur une longue vidéo');
  const samples = [{ time: 10, sat: 8, luma: 100 }, { time: 12, sat: 8, luma: 100 }, { time: 30, sat: 80, luma: 100 }, { time: 50, sat: 5, luma: 5 }, { time: 90, sat: 9, luma: 100 }, { time: 200, sat: 9, luma: 100 }];
  const sc = pickScreens(samples, [para(0, 'we talk', 100), para(100, 'as you can see here the retention is 8.4%', 200)], [90], 14, 6);
  check(sc.length === 2 && sc.every((x) => x.kind === 'screen') && sc.some((x) => x.time === 200) && sc.some((x) => x.time === 10 || x.time === 12), `pickScreens : écrans grisés seulement, ni coloré, ni noir, ni déjà retenu, écart minimal (${sc.map((x) => x.time).join(', ')} s)`);
  check(pickScreens(samples, [], [], 1, 6).length === 1, 'pickScreens : plafond respecté');
  const withScenes = pickFrames([{ time: 40, score: 0.8 }, { time: 300, score: 0.6 }], talk, 600, 6);
  check(withScenes.some((p) => p.kind === 'scene') && withScenes.some((p) => p.kind === 'cue'), 'pickFrames : changements de scène et images « cue » combinés');
  check(!hasScreenText('Type : jeu\nTexte : Shop 500 coins | Play') && !hasScreenText('Type : interface de jeu\nTexte : Buy 100') && hasScreenText('Type : interface web\nTexte : Plays 8 crédits'), 'hasScreenText : interface interne d’un jeu écartée, interface web gardée');
  check(hasScreenText('Type : tableau\nTexte : | Rétention | 8,4 % |') && !hasScreenText('Type : personne\nTexte : aucun') && !hasScreenText('Texte : aucun.') && !hasScreenText(undefined), 'hasScreenText : texte recopié détecté, « aucun » ignoré');
  const frames: FrameInfo[] = [
    { file: 'images/a.jpg', time: 65, kind: 'cue', description: 'Texte : Rétention 8,4 %' },
    { file: 'images/b.jpg', time: 300, kind: 'scene', description: 'Texte : aucun' },
    { file: 'images/c.jpg', time: 245, kind: 'cue', description: 'Texte : budget 8' },
  ];
  check(JSON.stringify(screensIn(frames, 0, 120).map((s) => s.time)) === '[65]', 'screensIn : seulement les images du morceau qui contiennent du texte');
  check(JSON.stringify(pickFicheImages(frames, kept).map((x) => x.file)) === '["images/a.jpg","images/c.jpg"]', 'pickFicheImages : images proches des faits importants, triées par instant');

  // Fiche : 6 sections, tableau, sources, « Pour ton projet »
  const sel = selectFacts(set);
  const parts: SynthesisParts = { summary: '- Le CPM est de 4 Robux [1:12]', actions: '### Pub\n- [ ] Budget 8 crédits par jour [4:00]', prudence: '- Sponsor Meshy [0:10]' };
  const md = assembleFiche({ ...parts, facts: sel });
  const order = ['## En 5 lignes', '## Actions par étape', '## Chiffres clés', '## Prudence', '## Passages sources'].map((h) => md.indexOf(h));
  check(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), 'assembleFiche : sections dans l’ordre imposé');
  check(!md.includes('## Pour ton projet') && !md.includes('## Réponse à ta demande'), 'assembleFiche : sans base de connaissances, aucune section « Pour ton projet »');
  check(md.includes('| Indicateur | Valeur | Horodatage |') && md.includes('| CPM moyen de 4 Robux par clic | 4 Robux ; 4 R$ | [1:12] |') && /\[4:00\]/.test(md), 'assembleFiche : tableau « indicateur | valeur | horodatage »');
  const src = md.slice(md.indexOf('## Passages sources'));
  check(src.indexOf('4:00') >= 0 && src.indexOf('1:12') >= 0 && !src.includes('Merci de vous abonner') && src.includes('importance 5/5'), 'assembleFiche : passages sources = faits les mieux notés avec horodatage');
  const withProject = assembleFiche({ ...parts, facts: sel, answer: 'Oui, utile : 8,4 % [2:00]', project: '- idée — lien avec « Budget pub »' });
  check(withProject.startsWith('## Réponse à ta demande') && withProject.indexOf('## Pour ton projet') > withProject.indexOf('## Prudence') && withProject.indexOf('## Pour ton projet') < withProject.indexOf('## Passages sources'), 'assembleFiche : réponse en tête, « Pour ton projet » entre Prudence et sources');
  const ficheMd = renderFiche({ meta: { id: ID, source: YT, local: false, title: 'T', channel: '', duration: 300, description: '', chapters: [], subtitles: [], autoCaptions: [], language: null }, transcript: { source: 'auto', lang: 'en', paragraphs: [] }, body: md, images: [], warnings: [] });
  check(ficheMd.includes(`[1:12](https://www.youtube.com/watch?v=${ID}&t=72s)`), 'renderFiche : horodatages du tableau et des sources = liens &t=');
  const ts = toolSummary({ ...parts, facts: sel });
  check(ts.includes('Le CPM est de 4 Robux') && ts.includes('Chiffres clés') && ts.length < 1200 && !ts.includes('Passages sources'), 'toolSummary : 5 lignes + chiffres clés principaux, léger');
  const fb = fallbackParts(sel);
  check(fb.summary.includes('[1:12]') && fb.actions.includes('- [ ] Fixer le budget') && /Aucun avertissement/.test(fb.prudence), 'fallbackParts : sections de secours tirées des seuls faits');

  // Lecture de la synthèse
  const sy = parseSynthesis('Intro à ignorer\n## Réponse à ta demande\nOui [1:00]\n## En 5 lignes\n- a\n## Actions par étape\n### Pub\n- [ ] x\n## Prudence\n- p\n## Autre chose\nignoré');
  check(sy.answer === 'Oui [1:00]' && sy.summary === '- a' && /### Pub/.test(sy.actions ?? '') && sy.prudence === '- p', 'parseSynthesis : sections reconnues par leur titre, le reste ignoré');
  check(!/•/.test(parseSynthesis('## En 5 lignes\n- • a\n• b\n## Prudence\n- p').summary ?? '') , 'parseSynthesis : puces doublées nettoyées');
  check(!parseSynthesis('rien de structuré').summary, 'parseSynthesis : texte sans section');

  // Garde-fous : chiffres et notes
  check(JSON.stringify(ungroundedNumbers('Le revenu est 13483 et 9 999 et 8,4 % [1:05]', ['Revenue 13,483 Robux', 'rétention 8,4 %'])) === '["9 999"]'.replace('9 999', '9999') || ungroundedNumbers('Le revenu est 13483 et 9999 [1:05]', ['Revenue 13,483 Robux']).join() === '9999', 'ungroundedNumbers : chiffre absent de la vidéo signalé, séparateurs ignorés');
  check(ungroundedNumbers('Rien de 12 ou 5 ici [10:45]', ['x']).length === 0, 'ungroundedNumbers : petits nombres et horodatages ignorés');
  check(ungroundedNumbers('Pic de 1,300 joueurs [1:05]', ['pic de 1 300 joueurs']).length === 0, 'ungroundedNumbers : « 1 300 » et « 1,300 » sont le même nombre');
  const hits: NoteHit[] = [{ title: 'Budget pub', path: 'Jeu/Budget pub.md', excerpt: 'On met 5 crédits', score: 0.8 }, { title: 'Budget pub', path: 'Jeu/Budget pub.md', heading: 'Test', excerpt: 'doublon', score: 0.4 }, { title: 'Monde', path: 'Monde/Zone.md', excerpt: 'Zone', score: 0.6 }];
  const mh = mergeNoteHits([hits]);
  check(mh.length === 3 && mh[0].score === 0.8, 'mergeNoteHits : classées par score');
  check(groundProject('- idée — lien avec « Budget pub » (Jeu/Budget pub.md)', hits).includes('Budget pub') && groundProject('- idée inventée sans citer', hits) === NO_PROJECT_LINK && groundProject('Aucune note de ta base ne se rapporte à ces faits.', hits) === NO_PROJECT_LINK, 'groundProject : l’idée doit citer une note retrouvée, sinon aucune idée inventée');
  const q = projectPrompt(sel, hits, 'demande');
  check(q.includes('Jeu/Budget pub.md') && q.includes('3 à 5 puces') && q.includes('N’utilise que le contenu des notes'), 'projectPrompt : notes citées et consignes');
  check(JSON.stringify(parseQueries('<think>x</think>["réglage du budget de pub", "rétention jour un", "réglage du budget de pub", "revenus par visite", "quatrième requête"]')) === '["réglage du budget de pub","rétention jour un","revenus par visite"]', 'parseQueries : JSON, doublons retirés, 3 au plus');
  check(parseQueries('1. réglage du budget\n2. rétention jour un').length === 2 && parseQueries('').length === 0, 'parseQueries : lignes numérotées, vide');
  check(fallbackQueries(sel, 'ma demande')[0] === 'ma demande' && fallbackQueries(sel).length >= 2, 'fallbackQueries : requêtes de secours sans modèle');
  check(notesQueriesPrompt(sel, 'x').includes('3 requêtes'), 'notesQueriesPrompt');

  // Versions du cache des faits
  const tr: TranscriptData = { source: 'auto', lang: 'en', paragraphs: [para(0, 'hello')] };
  const path = join(root, 'facts-test.json');
  const base: FactsFile = { version: FACTS_VERSION, key: factsKey('m1', tr), model: 'm1', complete: true, withScreens: true, chunks: [{ start: 0, end: 30, facts: sel }] };
  writeFileSync(path, JSON.stringify(base));
  check(loadFacts(path, 'm1', tr, true)?.chunks.length === 1, 'cache des faits : valable (même modèle, même texte, même version)');
  check(loadFacts(path, 'm2', tr, true) === null, 'cache des faits : autre modèle → refait');
  check(loadFacts(path, 'm1', { ...tr, paragraphs: [para(0, 'hello world')] }, true) === null, 'cache des faits : transcription différente → refait');
  writeFileSync(path, JSON.stringify({ ...base, version: FACTS_VERSION - 1 }));
  check(loadFacts(path, 'm1', tr, true) === null, 'cache des faits : ancienne version → refait');
  writeFileSync(path, JSON.stringify({ ...base, complete: false }));
  check(loadFacts(path, 'm1', tr, true) === null, 'cache des faits : extraction interrompue → pas considérée comme finie');
  writeFileSync(path, JSON.stringify({ ...base, withScreens: false }));
  check(loadFacts(path, 'm1', tr, true) === null && loadFacts(path, 'm1', tr, false) !== null, 'cache des faits : faits faits sans le texte des images → refaits seulement si le modèle vision est disponible');
  check(loadFacts(join(root, 'absent.json'), 'm1', tr, false) === null, 'cache des faits : fichier absent');
  check(FICHE_VERSION >= 2 && FACTS_VERSION >= 2 && FRAMES_VERSION >= 2, 'versions de cache : fiche, faits et images clés');
  check(clipSummary('x'.repeat(5000)).length <= SUMMARY_MAX_CHARS + 4, 'clipSummary : borné');
}

// ---------- Pipeline complet avec un faux Ollama (aucune IA réelle) ----------

interface FakeCall {
  kind: 'facts' | 'complements' | 'queries' | 'synthese' | 'projet' | 'autre';
  numCtx: number;
  think: unknown;
  system: string;
  prompt: string;
}

async function testPipeline(check: Check, root: string): Promise<void> {
  const calls: FakeCall[] = [];
  const opts = { psFullAbove: 16384, truncate: false, lastCtx: 0 };
  const server = createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/tags') return send(200, { models: [] });
    if (req.url === '/api/ps') {
      const full = opts.lastCtx <= opts.psFullAbove;
      return send(200, { models: [{ name: 'faux-modele', size: 10e9, size_vram: full ? 10e9 : 6e9, context_length: opts.lastCtx }] });
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw) as { messages: { role: string; content: string }[]; format?: { type?: string }; think?: unknown; options: { num_ctx: number } };
      const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
      const prompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
      opts.lastCtx = body.options.num_ctx;
      let kind: FakeCall['kind'] = 'autre';
      let content = '';
      if (body.format?.type === 'object' && /DÉJÀ RELEVÉ/.test(prompt)) {
        kind = 'complements';
        const t = /Texte horodaté :\n\[([\d:]+)\]/.exec(prompt)?.[1] ?? '0:00';
        // Le complément répète un fait déjà relevé (écarté par l'union) et en apporte un nouveau (gardé).
        content = JSON.stringify({ faits: [{ t, type: 'chiffre', fait: `Le budget publicitaire est de 8 crédits par jour (partie ${t})`, valeurs: ['8 crédits par jour'], importance: 5 }, { t, type: 'conseil', fait: `Ne pas lancer la pub avant d’avoir corrigé les bugs (complément ${t})`, valeurs: ['avant correction des bugs'], importance: 4 }] });
      } else if (body.format?.type === 'object') {
        kind = 'facts';
        const t = /Texte horodaté :\n\[([\d:]+)\]/.exec(prompt)?.[1] ?? '0:00';
        content = JSON.stringify({ faits: [{ t, type: 'chiffre', fait: `Le budget publicitaire est de 8 crédits par jour (partie ${t})`, valeurs: ['8 crédits par jour', '13,483 Robux'], importance: 5 }, { t, type: 'anecdote', fait: `Une blague sans intérêt à ${t}`, valeurs: [], importance: 1 }] });
      } else if (body.format?.type === 'array') {
        kind = 'queries';
        content = JSON.stringify(['budget publicitaire crédits par jour', 'rétention jour un', 'revenus Robux par visite']);
      } else if (/Tu relies/.test(prompt)) {
        kind = 'projet';
        content = '- Mettre 8 crédits par jour [0:00] — lien avec la note « Budget pub » (Jeu/Budget pub.md) : complète le budget prévu.';
      } else if (/Écris EXACTEMENT/.test(prompt)) {
        kind = 'synthese';
        content = `${/Demande de l’utilisateur/.test(prompt) ? '## Réponse à ta demande\nOui, utile : 8 crédits par jour [0:00].\n\n' : ''}## En 5 lignes\n- Budget de 8 crédits par jour [0:00]\n\n## Actions par étape\n### Pub\n- [ ] Régler le budget à 8 crédits par jour [0:00]\n\n## Prudence\n- Le sponsor n’est pas annoncé [0:00]`;
      }
      calls.push({ kind, numCtx: body.options.num_ctx, think: body.think, system, prompt });
      send(200, { message: { role: 'assistant', content }, prompt_eval_count: opts.truncate ? body.options.num_ctx : Math.ceil(prompt.length / 3), eval_count: 120, done_reason: 'stop' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const vdir = join(root, 'videos-pipe');
    const id = 'pipeline_01';
    const dir = join(vdir, id);
    mkdirSync(dir, { recursive: true });
    const meta: VideoMeta = { id, source: `https://www.youtube.com/watch?v=${id}`, local: false, title: 'Vidéo de test', channel: 'Chaîne', duration: 660, description: 'Sponsor : un outil', chapters: [], subtitles: [], autoCaptions: [], language: 'en' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const paragraphs = Array.from({ length: 22 }, (_, i) => para(i * 30, `texte de la minute ${formatTime(i * 30)} avec le budget de 8 crédits `.repeat(3)));
    writeFileSync(join(dir, 'transcript.json'), JSON.stringify({ source: 'auto', lang: 'en', paragraphs }));
    let model = 'faux-modele';
    const host: VideoHost = {
      tools: new VideoTools(join(root, 'tools-pipe'), undefined, (b) => `/faux/${b}`),
      dir: vdir,
      ollamaUrl: () => `http://127.0.0.1:${port}`,
      visionModel: async () => null,
      writerModel: async () => model,
      whisperReady: () => false,
      transcribe: async () => [],
    };
    const analyzer = new VideoAnalyzer(host);
    const ac = new AbortController();
    const logs: string[] = [];
    const onProgress = (p: { message: string; log?: boolean }) => p.log && logs.push(p.message);
    const noteQueries: string[][] = [];
    const notes = async (queries: string[]): Promise<NoteHit[]> => (noteQueries.push(queries), [{ title: 'Budget pub', path: 'Jeu/Budget pub.md', excerpt: 'Budget prévu : 5 crédits par jour.', score: 0.7 }]);

    // 1. Sans base de connaissances
    const r1 = await analyzer.analyze(id, { images: false }, ac.signal, onProgress).catch(() => null);
    check(r1 === null, 'pipeline : un identifiant nu n’est pas une entrée valide (lien ou fichier)');
    const url = meta.source;
    const a1 = await analyzer.analyze(url, { images: false }, ac.signal, onProgress);
    const factCalls = calls.filter((c) => c.kind === 'facts');
    const nChunks = factCalls.length;
    const compCalls = calls.filter((c) => c.kind === 'complements');
    check(nChunks === 4 && calls.filter((c) => c.kind === 'synthese').length === 1, `pipeline : passe 1 par morceau de 2 à 3 min (${nChunks} appels), passe 2 en un seul appel`);
    check(compCalls.length === nChunks && compCalls.every((c) => /Un premier relevé de ce passage existe déjà/.test(c.prompt) && /DÉJÀ RELEVÉ \(ne pas répéter\)/.test(c.prompt) && /Le budget publicitaire est de 8 crédits/.test(c.prompt)), 'pipeline : 2e extraction par morceau (compléments), avec la liste de ce qui est déjà relevé');
    check(compCalls.every((c) => c.numCtx === 16384 && c.think === false), 'pipeline : compléments avec le même contexte et sans réflexion');
    check(a1.markdown.includes('Ne pas lancer la pub avant d’avoir corrigé les bugs'), 'pipeline : un fait n’apparaissant qu’aux compléments arrive dans la fiche (union des deux extractions)');
    check(!!a1.stats && a1.stats.some((s) => s.pass === 'passe 1b (compléments)' && s.calls === nChunks), 'pipeline : passe 1b comptée à part (durée et tokens)');
    check(calls.every((c) => c.numCtx === 16384), 'pipeline : num_ctx explicite de 16384 dans chaque appel');
    check(calls.every((c) => c.think === false), 'pipeline : sans réflexion (think:false) par défaut');
    check(factCalls.every((c) => /Extrais UNIQUEMENT des faits/.test(c.prompt) && /EXPLOITABLES/.test(c.system)), 'pipeline : consignes strictes envoyées dans le message système');
    check(logs.some((l) => /prompt \d+\/16384 tok · réponse 120 tok/.test(l)), 'pipeline : tokens du prompt, de la réponse et num_ctx journalisés');
    check(logs.some((l) => /chargé : 10\.0 Go dont 10\.0 Go en mémoire vidéo \(100 %\)/.test(l)), 'pipeline : place en mémoire vidéo (/api/ps) journalisée');
    check(!a1.warnings.some((w) => /remplit tout le contexte/.test(w)), 'pipeline : pas de troncature signalée à tort');
    check(a1.markdown.includes('## En 5 lignes') && a1.markdown.includes('## Chiffres clés') && a1.markdown.includes('13,483 Robux') && a1.markdown.includes('## Prudence') && !a1.markdown.includes('## Pour ton projet'), 'pipeline : fiche à sections, chiffres clés, sans « Pour ton projet » sans base');
    check(!a1.markdown.includes('Une blague sans intérêt'), 'pipeline : faits d’importance < 3 absents de la fiche');
    check(a1.summary.includes('Budget de 8 crédits par jour') && a1.summary.includes('Chiffres clés') && a1.summary.length < 1800, 'pipeline : résumé de l’outil = 5 lignes + chiffres clés');
    check(!!a1.stats && a1.stats.some((s) => /passe 1/.test(s.pass) && s.calls === nChunks && s.promptTokens > 0 && s.evalTokens === 120 * nChunks) && a1.stats.some((s) => /passe 2/.test(s.pass)), 'pipeline : durée et tokens par passe');
    check(existsSync(join(dir, 'facts-sans-images.json')) && existsSync(join(dir, 'fiche-sans-images.md')), 'pipeline : faits et fiche mis en cache');

    // 2. Nouvelle demande : seule la passe 2 est refaite
    const before = calls.length;
    const a2 = await analyzer.analyze(url, { images: false, demande: 'ces informations sont-elles utiles ?' }, ac.signal, onProgress);
    const added = calls.slice(before);
    check(added.length === 1 && added[0].kind === 'synthese', `pipeline : nouvelle demande = faits repris du cache, passe 2 seule (${added.map((c) => c.kind).join(', ')})`);
    check(a2.markdown.startsWith('# ') && a2.markdown.includes('## Réponse à ta demande') && /ces informations sont-elles utiles/.test(added[0].prompt), 'pipeline : la demande est envoyée à la passe 2 et la réponse est en tête');

    // 3. Même demande : fiche reprise du cache
    const before3 = calls.length;
    const a3 = await analyzer.analyze(url, { images: false, demande: 'ces informations sont-elles utiles ?' }, ac.signal, onProgress);
    check(a3.cached && calls.length === before3, 'pipeline : même demande → fiche en cache, aucun appel');

    // 4. Avec la base de connaissances : « Pour ton projet »
    const before4 = calls.length;
    const a4 = await analyzer.analyze(url, { images: false, notes }, ac.signal, onProgress);
    const kinds4 = calls.slice(before4).map((c) => c.kind);
    check(kinds4.join() === 'synthese,queries,projet', `pipeline : avec base active → requêtes puis idées (${kinds4.join(', ')})`);
    check(noteQueries.length === 1 && noteQueries[0].length === 3, 'pipeline : 3 requêtes tirées des faits envoyées à la recherche dans les notes');
    check(a4.markdown.includes('## Pour ton projet') && a4.markdown.includes('« Budget pub »') && a4.fichePath.endsWith('-projet.md'), 'pipeline : section « Pour ton projet » avec la note citée');
    check(logs.some((l) => /Requêtes dans les notes/.test(l)), 'pipeline : requêtes journalisées');
    const none = await analyzer.analyze(url, { images: false, demande: 'x', notes: async () => [] }, ac.signal, onProgress);
    check(none.markdown.includes('Aucune note de ta base ne se rapporte'), 'pipeline : aucune note trouvée → phrase prévue, jamais d’idée inventée');

    // 5. Autre modèle pour la passe 1 : faits refaits
    const before5 = calls.length;
    model = 'autre-modele';
    await analyzer.analyze(url, { images: false, demande: 'encore une' }, ac.signal, onProgress);
    check(calls.slice(before5).filter((c) => c.kind === 'facts').length === nChunks, 'pipeline : autre modèle de passe 1 → faits refaits');
    model = 'faux-modele';

    // 6. Réflexion pour la passe 2
    const before6 = calls.length;
    await analyzer.analyze(url, { images: false, demande: 'avec réflexion', think: true }, ac.signal, onProgress);
    check(calls.slice(before6).some((c) => c.kind === 'synthese' && c.think === true), 'pipeline : think:true transmis à la passe 2 sur demande');

    // 7. Troncature probable : prompt ≥ contexte
    rmSync(join(dir, 'facts-sans-images.json'), { force: true });
    opts.truncate = true;
    const a7 = await analyzer.analyze(url, { images: false, demande: 'troncature' }, ac.signal, onProgress);
    opts.truncate = false;
    check(a7.warnings.some((w) => /remplit tout le contexte \(16384\)/.test(w)) && logs.some((l) => /TRONCATURE PROBABLE/.test(l)) && (a7.stats ?? []).some((s) => s.truncated > 0), 'pipeline : prompt ≥ num_ctx → troncature probable signalée (journal, avertissement, statistiques)');

    // 8. Repli du contexte quand le modèle ne tient pas dans la mémoire vidéo
    rmSync(join(dir, 'facts-sans-images.json'), { force: true });
    opts.psFullAbove = 12288;
    const before8 = calls.length;
    await analyzer.analyze(url, { images: false, demande: 'repli' }, ac.signal, onProgress);
    const used = calls.slice(before8).map((c) => c.numCtx);
    check(used[0] === 16384 && used[1] === 12288 && used.slice(1).every((n) => n === 12288), `pipeline : modèle partiellement hors mémoire vidéo → repli à 12288 pour la suite (${[...new Set(used)].join(', ')})`);
    check(logs.some((l) => /ne tient pas entièrement en mémoire vidéo avec 16384 tokens : contexte réduit à 12288/.test(l)), 'pipeline : repli journalisé');

    // 9. Anciennes fiches (sans version) : ignorées
    const old = 'ancienne_01';
    const odir = join(vdir, old);
    mkdirSync(odir, { recursive: true });
    writeFileSync(join(odir, 'meta.json'), JSON.stringify({ ...meta, id: old, source: `https://www.youtube.com/watch?v=${old}` }));
    writeFileSync(join(odir, 'fiche.md'), '# ancienne');
    writeFileSync(join(odir, 'fiche.md.json'), JSON.stringify({ summary: 'ancien résumé', images: [], warnings: [] }));
    writeFileSync(join(odir, 'transcription.md'), '#');
    const noTools: VideoHost = { ...host, tools: new VideoTools(join(root, 'tools-absents-2'), undefined, () => null) };
    const msg = await failure(new VideoAnalyzer(noTools).analyze(`https://www.youtube.com/watch?v=${old}`, {}, ac.signal));
    check(!!msg && /ne sont pas installés/.test(msg), 'cache : fiche d’une ancienne version (sans « version ») non reprise, elle est recalculée');
  } finally {
    server.close();
  }
}

// ---------- Texte de la fiche ----------

function testFicheText(check: Check): void {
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
  check(ficheName(undefined, true, true) === 'fiche-projet.md' && ficheName('', false, true) === 'fiche-sans-images-projet.md' && /^fiche-[0-9a-f]{10}-projet\.md$/.test(ficheName('prix', true, true)), 'ficheName : fiche avec la section « Pour ton projet » à part');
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
  writeFileSync(join(dir, 'fiche.md.json'), JSON.stringify({ version: FICHE_VERSION, summary: 'Texte.', images: ['images/f01-t0010.jpg'], warnings: [] }));
  writeFileSync(join(dir, 'transcription.md'), '# Transcription\n');
  writeFileSync(join(dir, 'frames.json'), JSON.stringify({ version: FRAMES_VERSION, items: [{ file: 'images/f01-t0010.jpg', time: 10, kind: 'scene', description: 'Un schéma' }] }));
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

// ---------- Garde-fous du code (video-checks.ts) ----------

const SCREEN_STATS = [
  'Type : tableau de statistiques',
  '',
  'Texte :',
  'Benchmarks based on experiences with similar players',
  '',
  '| Indicateur | Valeur | Variation | Position | 50th | 90th |',
  '| --- | --- | --- | --- | --- | --- |',
  '| Average playtime | 29.6 min | ↓ 5.6% | 80th | 20.4 min | 41.4 min |',
  '| Day 1 retention | 17.44% | ↑ 13.2% | 88th | 13.17% | 17.70% |',
  '| Average revenue per paying user | $134.1 | ↑ 26.6% | 84th | 87.1 | 173.9 |',
  '| Qualified play through rate | 0.81% | ↓ 2.1% | 44th | 0.87% | 1.31% |',
].join('\n');

function testChecks(check: Check): void {
  const f = (t: string, fait: string, valeurs: string[], importance: number, type: Fact['type'] = 'chiffre', etape?: Fact['etape']): Fact => ({ t, sec: parseTimestamp(t), type, fait, valeurs, importance, ...(etape ? { etape } : {}) });

  // Nombres et comparaisons
  check(parseNumber('13,483,776') === 13483776 && parseNumber('29.6') === 29.6 && parseNumber('2,5') === 2.5 && parseNumber('aucun') === null, 'parseNumber : séparateurs de milliers et décimales, texte sans nombre');
  check(verifyComparison('Durée moyenne de 29,6 min, inférieure à la moyenne de 20,4 min') === false, 'verifyComparison : « 29,6 inférieur à 20,4 » est faux');
  check(verifyComparison('Durée moyenne de 29,6 min, supérieure à la moyenne de 20,4 min') === true && verifyComparison('Un chiffre sans comparaison 12') === null, 'verifyComparison : comparaison juste confirmée, phrase sans comparaison ignorée');
  const sc = sanitizeComparisons('- La durée moyenne de jeu par session de 29,6 min est inférieure à la moyenne de 20,4 min sur la période étudiée [5:22].\n- Le taux de 17,44 % est supérieur à la médiane de 13,17 % [5:22].\n- La mise à jour était plus longue que prévu et tout le monde a attendu.');
  check(!/inférieure/.test(sc.text) && /29,6 min/.test(sc.text) && /supérieur à la médiane de 13,17/.test(sc.text) && /plus longue que prévu/.test(sc.text) && sc.removed.length === 1, `sanitizeComparisons : fausse comparaison retirée (valeur gardée), juste gardée, phrase sans nombre intacte (${sc.removed.length} retirée)`);
  check(cleanFactText('Durée de 29,6 min, ce qui est inférieur à la moyenne de 20,4 min') === 'Durée de 29,6 min' && cleanFactText('Retention de 8,4 %') === 'Retention de 8,4 %', 'cleanFactText : la comparaison du modèle est retirée du fait, les valeurs restent');
  const cleaned = selectFacts([f('5:22', 'Durée de jeu de 29,6 min, inférieure à la moyenne de 20,4 min', ['29,6 min'], 5)]);
  check(cleaned.length === 1 && !/inférieur/.test(cleaned[0].fait) && cleaned[0].valeurs[0] === '29,6 min', 'selectFacts : comparaison fausse retirée du fait');

  // Unités monétaires
  const voice = 'so in total I made thirteen million robux which is about 51 thousand dollars and I spent 36 thousand';
  check(!stripInventedCurrency('Revenu moyen de 134,1 $ par payant', voice).text.includes('$'), 'stripInventedCurrency : « $ » absent de la source retiré');
  check(stripInventedCurrency('Soit 51 000 $ [9:00]', voice).removed.length === 0 && stripInventedCurrency('Soit 51K $', voice).removed.length === 0, 'stripInventedCurrency : une somme dite en dollars garde son unité');

  // Tableaux lus à l'écran
  const tables = parseScreenTables([{ time: 322.5, text: SCREEN_STATS }]);
  check(tables.length === 1 && tables[0].rows.length === 4, 'parseScreenTables : un tableau, 4 lignes recopiées');
  const shown = tables.length ? renderScreenTable(tables[0]) : '';
  check(shown.includes('| Indicateur | Valeur | Variation | Position | 50th | 90th |') && shown.includes('| Average playtime | 29.6 min | ↓ 5.6% | 80th | 20.4 min | 41.4 min |') && shown.includes('| Day 1 retention | 17.44% | ↑ 13.2% | 88th | 13.17% | 17.70% |'), 'renderScreenTable : colonnes d’origine, lignes recopiées telles quelles');
  check(shown.includes('134.1') && !shown.includes('$134.1'), 'renderScreenTable : « $ » inventé devant 134.1 retiré');
  check(/Average playtime[^\n]*au-dessus de la médiane[^\n]*en dessous du 90e/.test(shown) && /Qualified play through rate[^\n]*en dessous de la médiane/.test(shown), 'tableReading : positions par rapport à la médiane et au 90e percentile calculées par le code');
  check(!repairScreenText(SCREEN_STATS).includes('$134.1'), 'repairScreenText : « $ » inventé retiré du texte lu');
  check(parseScreenTables([{ time: 1, text: 'Type : jeu\nTexte : Shop 500 coins' }]).length === 0, 'parseScreenTables : pas de tableau, rien recopié');
  const stacked = parseScreenTables([{ time: 322.5, text: 'Type : tableau de statistiques\n\nTexte :\nBenchmarks\nDaily\n\nAverage playtime\n29.6 min ↓ 5.6%\n80th\n50th 20.4 min\n90th 41.4 min\n\nDay 1 retention\n17.44% ↑ 13.2%\n88th\n50th 13.17%\n90th 17.70%\n\nQualified play through rate...\n0.81% ↓ 2.1%\n44th\n50th 0.87%\n90th 1.31%' }]);
  const stackedShown = stacked.length ? renderScreenTable(stacked[0]) : '';
  check(stacked.length === 1 && stacked[0].rows.length === 3 && stackedShown.includes('| Average playtime | 29.6 min | ↓ 5.6% | 80th | 20.4 min | 41.4 min |') && stackedShown.includes('| Qualified play through rate... | 0.81% | ↓ 2.1% | 44th | 0.87% | 1.31% |') && /Average playtime : 29.6 min — au-dessus de la médiane/.test(stackedShown), 'parseScreenTables : tableau écrit en blocs empilés remis en tableau, valeurs inchangées, lecture calculée');
  check(parseScreenTables([{ time: 1, text: 'Texte :\nScore\n12 points\nNiveau\n3' }]).length === 0, 'parseScreenTables : deux lignes « nom / valeur » sans repères ne font pas un tableau');

  // Actions : uniquement des actions à l'infinitif, issues d'un fait d'action
  const facts = [
    f('1:00', 'Choisir comme objectif de pub « Plays » avec 8 crédits par jour', ['Plays', '8 crédits par jour'], 5, 'reglage', 'pub'),
    f('2:00', 'Le jeu a eu 15 300 joueurs au pic de la mise à jour', ['15 300 joueurs'], 5, 'chiffre', 'mises_a_jour'),
    f('3:00', 'Attendre que les bugs soient corrigés avant de lancer une publicité', ['avant correction'], 5, 'avertissement', 'lancement'),
  ];
  const act = filterActions('### Pub\n- [ ] Régler l’objectif Plays avec 8 crédits par jour [1:00]\n### Mises à jour\n- [ ] Le jeu a eu 15 300 joueurs au pic de la mise à jour [2:00]\n### Lancement\n- [ ] Attendre la correction des bugs avant de lancer une publicité [3:00]\n- [ ] Faire de la pub [9:00]', facts);
  check(act.kept === 2 && /Régler l’objectif Plays/.test(act.text) && /Attendre la correction/.test(act.text) && !/Le jeu a eu/.test(act.text) && !/Faire de la pub/.test(act.text) && !/### Mises à jour/.test(act.text), `filterActions : infinitifs tirés d’un fait d’action gardés, constat et ligne sans source retirés, titre vide supprimé (${act.dropped.length} retirées)`);
  check(startsWithInfinitive('Régler le budget') && startsWithInfinitive('**Lancer** une pub') && !startsWithInfinitive('Le jeu a eu 3 joueurs') && !startsWithInfinitive('Budget de 8 crédits'), 'startsWithInfinitive : verbe à l’infinitif reconnu, article ou nom refusé');

  // Chiffres clés : limite, doublons, détails inutiles, tableau d'écran déjà recopié
  const many: Fact[] = Array.from({ length: 24 }, (_, i) => f(formatTime(60 + i * 40), `Indicateur numéro ${i} mesuré sur la période pour le jeu`, [`${1000 + i * 7} joueurs`], 3 + (i % 3)));
  const extra = [
    f('0:30', 'Solde du compte affiché : 4,60', ['4,60'], 5),
    f('9:00', 'Total gagné de 13 483 776 Robux', ['13 483 776 Robux'], 5),
    f('9:20', 'Revenu total de 13 483 776 Robux en un an', ['13 483 776 Robux'], 4),
    f('5:22', 'Durée moyenne de jeu de 29,6 min', ['29,6 min'], 5),
  ];
  const sp = splitFigures([...many, ...extra], 14, tables);
  check(sp.main.length === 14 && sp.main.length + sp.rest.length === many.length + 1, `splitFigures : 14 lignes au plus, le reste à part, doublon et détail « solde » retirés (${sp.main.length} + ${sp.rest.length})`);
  check(!sp.main.concat(sp.rest).some((x) => /Solde/.test(x.fait) || x.t === '9:20' || /29,6/.test(x.valeurs.join())), 'splitFigures : ni solde, ni doublon, ni chiffre déjà dans le tableau recopié');
  check(sp.main.some((x) => x.t === '9:00') && sp.main.every((x, i) => i === 0 || x.sec >= sp.main[i - 1].sec), 'splitFigures : le plus important gardé, ordre de la vidéo');
  const burst = Array.from({ length: 8 }, (_, i) => f(`2:0${i}`, `Résultat numéro ${i} de la première campagne`, [`${100 + i} clics`], 5));
  const sb = splitFigures([...burst, f('6:15', 'Pic de 15,3 mille joueurs lors de la mise à jour', ['15,3 mille'], 5)], 14, []);
  check(sb.main.filter((x) => x.sec >= 120 && x.sec < 128).length === 3 && sb.main.some((x) => x.t === '6:15') && sb.rest.length === 5, `splitFigures : 3 lignes au plus par fenêtre de 20 s, le surplus dans « Tous les chiffres » (${sb.main.length} + ${sb.rest.length})`);
  const drop = parseScreenTables([{ time: 265, text: 'Texte :\n| Indicateur | Valeur | Variation | 50th |\n|---|---|---|---|\n| Day 1 retention | 12.75% | ↓ 872% | 6.69% |' }]);
  check(drop.length === 1 && drop[0].notes.some((n) => /baisse ne peut pas dépasser 100/.test(n)) && drop[0].lines.some((l) => l.includes('↓ 872%')), 'parseScreenTables : « ↓ 872% » recopié tel quel mais signalé comme douteux (une baisse ne dépasse pas 100 %)');
  const ficheTables = assembleFiche({ summary: '- a', actions: '- [ ] Régler x [1:00]', prudence: '- p', facts: [...many, ...extra], tables });
  check(ficheTables.includes('### Tableaux lus à l’écran') && ficheTables.includes('<details>') && ficheTables.includes(`Tous les chiffres (${sp.rest.length} de plus)`) && ficheTables.lastIndexOf('<details>') > ficheTables.indexOf('## Passages sources'), 'assembleFiche : tableaux d’écran recopiés, « Tous les chiffres » repliés en fin de fiche');
  check(!assembleFiche({ summary: '- a', actions: '- b', prudence: '- p', facts: [f('1:00', 'Total de 100 joueurs', ['100 joueurs'], 5)] }).includes('<details>'), 'assembleFiche : pas de bloc « Tous les chiffres » quand tout tient');

  // Prudence : sans doublon
  const dd = dedupeBullets('- **Sponsor Meshy** : outil promu, avantage reçu [8:00]\n- **Titre** : promesse gonflée [0:10]\n- **Meshy** : le sponsor offre des crédits gratuits à l’auteur [8:30]\n- **Biais du survivant** : un seul succès montré [9:00]\n- **Affirmation non prouvée** : la plateforme pousse les jeux qui se mettent à jour [7:00]');
  check(dd.text.split('\n').length === 4 && dd.dropped.length === 1 && /Sponsor Meshy/.test(dd.text) && !/offre des crédits/.test(dd.text), 'dedupeBullets : sponsor cité une seule fois');
  check(dedupeBullets('- **Titre** : a [0:10]\n- **Titre** : b autre chose [0:20]\n- Autre point', ['titre']).text === '- Autre point', 'dedupeBullets : rubrique « titre » retirée quand le code l’écrit');

  // Titre : puce calculée
  const money = [f('9:00', 'Total gagné de 13,483,776 Robux', ['13,483,776 Robux'], 5), f('9:10', 'Conversion : environ 51,000 $ au total', ['51,000 $'], 5)];
  const claim = titleClaimLine('I made $10M with Robux in one year', money);
  check(!!claim && claim.includes('13 483 776') && claim.includes('51 000') && claim.includes('[9:00]') && claim.includes('[9:10]'), `titleClaimLine : titre, Robux et dollars avec leurs chiffres exacts (${claim?.slice(0, 140)})`);
  check(titleClaimLine('How I made my first game', money) === null && titleClaimLine('I made $10M', [f('1:00', 'Fait', ['5'], 3)]) === null, 'titleClaimLine : rien sans titre ambigu ni totaux dans les faits');

  // finalizeParts : tout ensemble
  const fin = finalizeParts(
    {
      answer: 'Oui, utile : la durée de 29,6 min est inférieure à la moyenne de 20,4 min [5:22].',
      summary: '- Revenu de 134,1 $ par payant [5:22]',
      actions: '### Pub\n- [ ] Régler l’objectif Plays avec 8 crédits par jour [1:00]\n- [ ] Le jeu a eu 15 300 joueurs [2:00]',
      prudence: '- **Sponsor Meshy** : outil promu [8:00]\n- **Meshy** : offre reçue gratuitement par l’auteur [8:30]\n- **Titre** : le titre est confirmé [0:10]',
    },
    { title: 'I made $10M with Robux in one year', facts: [...facts, ...money], corpus: voice },
  );
  check(!/inférieure/.test(fin.parts.answer ?? '') && !/134,1 \$/.test(fin.parts.summary ?? '') && !/Le jeu a eu/.test(fin.parts.actions ?? '') && (fin.parts.prudence ?? '').match(/Meshy/g)?.length === 1 && !/est confirmé/.test(fin.parts.prudence ?? '') && fin.notes.length >= 3, `finalizeParts : comparaison, unité inventée, constat dans les actions, doublon et titre traités (${fin.notes.length} notes)`);
  const finFallback = finalizeParts({ actions: '- [ ] Le jeu a eu 15 300 joueurs [2:00]' }, { title: 'T', facts, corpus: '' });
  check(/Choisir comme objectif/.test(finFallback.parts.actions ?? ''), 'finalizeParts : aucune action valable → actions de secours tirées des faits');

  // Consignes : génériques, sections selon la part
  const p1 = extractPrompt({ title: 'T', channel: '', duration: 300 }, { start: 0, end: 100, paragraphs: [{ t: 0, end: 10, text: 'texte' }] } as never, []);
  check(!/Meshy|Bloons|263|Fisch|Pop a Balloon|Creator Rewards|admin abuse/i.test(p1 + EXTRACT_SYSTEM + SYNTH_SYSTEM), 'consignes envoyées au modèle : génériques, aucune mention d’une vidéo précise');
  const meta = { title: 'T', channel: 'C', duration: 100, description: '' };
  const pa = synthesisPrompt({ meta, facts, demande: 'est-ce utile ?' }, 'a');
  const pb = synthesisPrompt({ meta, facts, demande: 'est-ce utile ?' }, 'b');
  check(pa.includes('## Actions par étape') && pa.includes('## Prudence') && !pa.includes('## En 5 lignes') && !pa.includes('## Réponse à ta demande'), 'synthesisPrompt (part a) : actions et prudence seulement');
  check(pb.includes('## En 5 lignes') && pb.includes('## Réponse à ta demande') && !pb.includes('## Actions par étape') && !pb.includes('## Prudence'), 'synthesisPrompt (part b) : réponse et 5 lignes seulement');
  check(FACTS_VERSION >= 5 && FICHE_VERSION >= 6 && FRAMES_VERSION >= 6, 'versions : faits, fiche et images invalidés par les nouvelles consignes');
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
