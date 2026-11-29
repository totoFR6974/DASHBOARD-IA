// Évaluation RÉELLE (locale, gratuite) du module Vidéo : vrai Ollama, vrais yt-dlp / ffmpeg déjà installés.
// Usage : HUB_DATA_DIR=<dossier de test> npm run eval:video
//
// Variables (toutes facultatives sauf HUB_DATA_DIR) :
//   EVAL_VIDEO          identifiant YouTube (défaut xqHXDYbuF2w) ; meta.json et transcript.json doivent déjà être
//                       dans <HUB_DATA_DIR>/videos/<id>/ (copiés d'une analyse précédente), sinon la vidéo est lue en ligne
//   EVAL_DEMANDE        demande posée (défaut : « ces informations sont-elles utiles et exploitables ? », « - » = aucune)
//   EVAL_FACTS_MODEL    modèle de la passe 1 (défaut : qwen3:14b)
//   EVAL_SYNTH_MODEL    modèle de la passe 2 (défaut : celui de la passe 1)
//   EVAL_VISION_MODEL   modèle vision (défaut : qwen3-vl:8b-instruct ; « none » = pas d'images)
//   EVAL_FACTS_ONLY=1   s'arrête après la passe 1 (faits) et mesure le RAPPEL : quels faits de la liste de référence sont dans le cache des faits
//   EVAL_THINK=1        réflexion activée pour la passe 2
//   EVAL_SYNTH_CLAUDE=1 passe 2 par Claude Haiku (VRAI Claude : consomme le quota ; la passe 1 et les images restent sur Ollama)
//   EVAL_SPLIT=1        passe 2 en deux appels (a : actions et prudence ; b : réponse et 5 lignes)
//   EVAL_NOTES_DIR     dossier de notes .md de TEST : active la section « Pour ton projet » (recherche par mots-clés)
//   EVAL_TOOLS_DIR      dossier des outils (yt-dlp, ffmpeg) ; défaut : <APPDATA>/Hub IA/tools/video (lecture seule)
//   OLLAMA_URL          défaut http://127.0.0.1:11434
//   EVAL_OUT            fichier où copier la fiche obtenue
// Rien n'est écrit hors de HUB_DATA_DIR (et de EVAL_OUT) ; aucun appel à Claude, sauf avec EVAL_SYNTH_CLAUDE=1 (passe 2 seulement).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { VideoAnalyzer, type VideoHost, type VideoProgress } from '../src/main/video';
import { comparisonsIn, startsWithInfinitive } from '../src/main/video-checks';
import type { NoteHit } from '../src/main/video-facts';
import { ClaudeProvider } from '../src/main/providers/claude';
import { claudeSynthesizer } from '../src/main/video-synth-claude';
import { VideoTools } from '../src/main/video-tools';

const dataDir = process.env.HUB_DATA_DIR;
if (!dataDir) {
  console.error('HUB_DATA_DIR est obligatoire (dossier de test, jamais le vrai dossier de données du hub).');
  process.exit(2);
}
const ollama = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const id = process.env.EVAL_VIDEO || 'xqHXDYbuF2w';
const demandeEnv = process.env.EVAL_DEMANDE ?? 'ces informations sont-elles utiles et exploitables ?';
const demande = demandeEnv === '-' ? undefined : demandeEnv;
const factsModel = process.env.EVAL_FACTS_MODEL || 'qwen3:14b';
const synthModel = process.env.EVAL_SYNTH_MODEL || factsModel;
const visionEnv = process.env.EVAL_VISION_MODEL || 'qwen3-vl:8b-instruct';
const images = visionEnv !== 'none';
const think = process.env.EVAL_THINK === '1';
const split = process.env.EVAL_SPLIT === '1';
const factsOnly = process.env.EVAL_FACTS_ONLY === '1';
const synthClaude = process.env.EVAL_SYNTH_CLAUDE === '1';
let claudeCalls = 0;
const realClaude = claudeSynthesizer(() => new ClaudeProvider(() => ''), () => join(dataDir!, 'workspace'));
const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
const toolsDir = process.env.EVAL_TOOLS_DIR || join(appData, 'Hub IA', 'tools', 'video');

/** Recherche par mots-clés dans un dossier de notes de TEST (aucune base réelle). */
function notesFrom(dir: string): (queries: string[]) => Promise<NoteHit[]> {
  const files = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ path: f.replace(/\\/g, '/'), text: readFileSync(join(dir, f), 'utf8') }));
  return async (queries) => {
    const out: NoteHit[] = [];
    for (const q of queries) {
      const words = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4);
      for (const f of files) {
        const low = f.text.toLowerCase();
        const score = words.filter((w) => low.includes(w)).length / Math.max(1, words.length);
        if (score > 0) out.push({ title: f.path.replace(/\.md$/, '').split('/').pop() ?? f.path, path: f.path, excerpt: f.text.slice(0, 700), score });
      }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 8);
  };
}

async function installedModels(): Promise<string[]> {
  const r = await fetch(`${ollama}/api/tags`);
  const j = (await r.json()) as { models?: { name: string }[] };
  return (j.models ?? []).map((m) => m.name);
}

const checks: [string, (t: string) => boolean][] = [
  ['1. Méthode de concept (jeu éprouvé hors Roblox, vérifier qu’il n’existe pas) + exemples', (t) => /(fisch|forge|pop a balloon|stardew|bloons|jacksmith)/i.test(t) && (t.match(/fisch|the forge|pop a balloon|stardew|bloons|jacksmith/gi) ?? []).length >= 2 && /(exist|adapt|prouv|valid)/i.test(t)],
  ['2. Réglages pub (Plays, 8 crédits/jour, ~2 %, 0,008–0,015, 263 R$, ×2)', (t) => [/plays/i, /8 cr[ée]dits?/i, /(2\s?%|2,0|≈\s?2)/, /0[.,]008/, /263/, /(×\s?2|x\s?2|doubl)/i].filter((r) => r.test(t)).length >= 5],
  ['3. Une partie compte si le joueur reste ≥ 5 min après le clic', (t) => /5\s?min/i.test(t) && /(clic|click)/i.test(t) && /(reste|rester|stay|session|partie|play)/i.test(t)],
  ['4. Bugs au lancement tuent la rétention : pas de pub avant correction', (t) => /bug/i.test(t) && /r[ée]tention/i.test(t) && /pub|ads?\b|publicit/i.test(t)],
  ['5. Les 6 indicateurs (29,6 min ; 17,44 % ; 3,25 % ; 3,41 % ; 134,1 ; 0,81 %)', (t) => [/29[.,]6/, /17[.,]44/, /3[.,]25/, /3[.,]41/, /134[.,]1/, /0[.,]81/].filter((r) => r.test(t)).length >= 5],
  ['6. Stand « suivre la prochaine mise à jour » (joueurs ×3, page d’accueil)', (t) => /(suivre|follow|notification)/i.test(t) && /(×\s?3|x\s?3|3\s?fois|triple|tripl)/i.test(t)],
  ['7. Mises à jour : « admin abuse », pic 15,3K, YouTubeurs, 1/semaine, week-end', (t) => /admin abuse/i.test(t) && /15[.,]3\s?k/i.test(t) && /(youtub|influen)/i.test(t)],
  ['8. Coûts et revenus (36K, 50–100K, 2M Creator Rewards, 13,48M ≈ 51K $)', (t) => [/36\s?k/i, /50\s?(?:à|-|–|to)\s?100\s?k/i, /2\s?m\b/i, /13[.,]48/, /51\s?k/i].filter((r) => r.test(t)).length >= 4],
  ['9. Prudence : sponsor Meshy, titre gonflé, biais du survivant, affirmation non vérifiée', (t) => /meshy/i.test(t) && /survivant/i.test(t) && /(titre|10\s?m)/i.test(t) && /(non prouv|non v[ée]rifi|aucune preuve|pas de preuve|algorithme)/i.test(t)],
];
/** Faits PRONONCÉS ou affichés dans la vidéo de test, à retrouver dans le cache de la passe 1 (motifs sur le texte « fait + valeurs »). */
const recallItems: [string, RegExp][] = [
  ['partie comptée seulement après 5 min', /(cinq|5|five)\s*(?:min|minutes)/i],
  ['CTR d’environ 2 %', /2[.,]\d+\s?%|\bctr\b|taux de clic/i],
  ['coût par partie 0,008–0,015', /0[.,]0(?:08|11|15)|\bcpp\b/i],
  ['doubler le budget le lendemain', /(?:deux fois|2 fois|×\s?2|x\s?2|doubl)/i],
  ['joueurs ×3 (stand « suivre la mise à jour »)', /tripl|×\s?3|3 fois|trois fois/i],
  ['stand / invitation à suivre la mise à jour', /stand|invit|suivre|follow/i],
  ['événement « admin abuse »', /admin/i],
  ['YouTubeurs', /youtub|bags/i],
  ['une mise à jour par semaine', /hebdo|chaque semaine|par semaine|weekly|(?:mise à jour|update)s?[^.]{0,30}semaine|manqué[^.]{0,20}semaine/i],
  ['pics du week-end', /week-?end/i],
  ['50 à 100K R$ par mise à jour', /50[,. ]?000/],
  ['Creator Rewards (nom)', /creator rewards|récompenses? (?:de |des )?créateurs?/i],
  ['2M R$ de Creator Rewards', /2 million|\b2M\b/i],
];
const generic = /(persévér|il faut tester|faire de la pub|rester motivé|ne jamais abandonner|travailler dur)/i;

/** Corps d'une section « ## titre » de la fiche (jusqu'au prochain « ## » ou au bloc <details>). */
function section(md: string, title: string): string {
  const m = new RegExp(`^## ${title}[^\\n]*\\n([\\s\\S]*?)(?=^## |^<details>|(?![\\s\\S]))`, 'm').exec(md);
  return m?.[1].trim() ?? '';
}

/** Contrôles de qualité automatiques (en plus des 9 points de la liste) : OUI = rien à signaler. */
function qualityChecks(md: string): { label: string; ok: boolean; detail: string }[] {
  const out: { label: string; ok: boolean; detail: string }[] = [];
  // Hors tableaux recopiés de l'écran : seuls les textes écrits par le programme ou le modèle comptent (les lectures calculées par le code sont vraies par construction).
  const body = md.split('\n').filter((l) => !/^\|/.test(l)).join('\n');
  const bad = comparisonsIn(body).filter((c) => c.ok === false);
  const written = ['Réponse à ta demande', 'En 5 lignes', 'Actions par étape', 'Prudence'].map((s) => section(md, s)).join('\n');
  const unknown = comparisonsIn(written).filter((c) => c.ok === null);
  out.push({ label: 'Aucune fausse comparaison de nombres', ok: bad.length === 0, detail: bad.map((c) => c.sentence.slice(0, 140)).join(' / ') });
  out.push({ label: 'Aucune comparaison invérifiable (écrite par le modèle)', ok: unknown.length === 0, detail: unknown.map((c) => c.sentence.slice(0, 140)).join(' / ') });
  const actions = section(md, 'Actions par étape')
    .split('\n')
    .filter((l) => /^\s*-\s/.test(l));
  const notInf = actions.filter((l) => !startsWithInfinitive(l.replace(/^\s*-\s*(\[[ xX]\]\s*)?/, '')));
  out.push({ label: `Actions par étape : toutes à l’infinitif (${actions.length} actions)`, ok: actions.length > 0 && notInf.length === 0, detail: notInf.map((l) => l.trim().slice(0, 100)).join(' / ') });
  const keyRows = section(md, 'Chiffres clés')
    .split('\n')
    .filter((l) => /^\| .* \| \[\d+:\d{2}[^\]]*\]/.test(l) || /^\| .* \| \[[^\]]*\]\(/.test(l));
  out.push({ label: `Chiffres clés : 12 à 15 indicateurs chronométrés (${keyRows.length})`, ok: keyRows.length >= 12 && keyRows.length <= 15, detail: '' });
  out.push({ label: 'Bloc « Tous les chiffres » replié en fin de fiche', ok: /<details>[\s\S]*Tous les chiffres/.test(md), detail: '' });
  const pr = section(md, 'Prudence').split('\n').filter((l) => /^\s*-\s/.test(l));
  const brands = new Map<string, number>();
  for (const l0 of pr) for (const n of new Set(l0.replace(/\]\(https?:[^)]*\)/g, ']').match(/\p{Lu}[\p{L}\d]{4,}/gu) ?? [])) brands.set(n, (brands.get(n) ?? 0) + 1);
  const dup = [...brands].filter(([n, c]) => c > 1 && !/^(Roblox|Robux|Selon|Attention|Titre|Sponsor|Aucune|Biais|Affirmation|Prudence)$/.test(n));
  out.push({ label: 'Prudence : aucune marque ou sujet cité dans deux puces', ok: dup.length === 0, detail: dup.map(([n, c]) => `${n} ×${c}`).join(', ') });
  const answer = section(md, 'Réponse à ta demande');
  out.push({ label: `Réponse à ta demande : courte (≤ 5 lignes) et chiffrée (${answer.split('\n').filter(Boolean).length} lignes)`, ok: !!answer && answer.split('\n').filter(Boolean).length <= 5 && /\d/.test(answer), detail: '' });
  return out;
}

/** Rappel de la passe 1 : les faits de la liste retrouvés dans <HUB_DATA_DIR>/videos/<id>/facts.json, et le coût en temps par appel. */
function reportRecall(calls: { label: string; ms: number; prompt: number; out: number }[], total: number): void {
  const file = join(dataDir!, 'videos', id, images ? 'facts.json' : 'facts-sans-images.json');
  const f = JSON.parse(readFileSync(file, 'utf8')) as { chunks: { start: number; end: number; facts: { t: string; fait: string; valeurs: string[]; importance: number; type: string }[] }[] };
  const facts = f.chunks.flatMap((c) => c.facts);
  console.log(`\nPasse 1 seule :${f.chunks.length} morceaux, ${facts.length} faits · durée totale ${total.toFixed(0)} s`);
  for (const label of ['faits', 'compléments']) {
    const l = calls.filter((c) => c.label === label);
    if (l.length) console.log(`  ${label} : ${l.length} appel(s) · ${(l.reduce((n, c) => n + c.ms, 0) / 1000).toFixed(0)} s · prompt ${l.reduce((n, c) => n + c.prompt, 0)} tok · réponse ${l.reduce((n, c) => n + c.out, 0)} tok`);
  }
  let hit = 0;
  console.log('\nRappel (faits de la liste présents dans le cache de la passe 1) :');
  for (const [name, re] of recallItems) {
    const m = facts.filter((x) => re.test(`${x.fait} ${x.valeurs.join(' ')}`));
    if (m.length) hit++;
    console.log(`  ${m.length ? 'OUI' : 'non'}  ${name}${m.length ? `  [${m.slice(0, 3).map((x) => `${x.t}/${x.importance}`).join(' ')}]` : ''}`);
  }
  console.log(`Rappel : ${hit}/${recallItems.length}`);
}

async function main(): Promise<void> {
  const models = await installedModels();
  for (const m of [factsModel, synthModel, ...(images ? [visionEnv] : [])]) if (!models.includes(m)) throw new Error(`Modèle absent d'Ollama : ${m} (installés : ${models.join(', ')})`);
  const host: VideoHost = {
    tools: new VideoTools(toolsDir, () => undefined),
    dir: join(dataDir!, 'videos'),
    ollamaUrl: () => ollama,
    visionModel: async () => (images ? visionEnv : null),
    writerModel: async () => factsModel,
    synthesisModel: async () => synthModel,
    synthesisClaude: () => synthClaude,
    // Évaluation : un échec de Claude arrête tout (pas de repli sur Ollama : le GPU est partagé, l'évaluation serait longue).
    claudeSynthesis: async (req) => {
      claudeCalls++;
      try {
        return await realClaude(req);
      } catch (err: any) {
        console.error(`Claude Haiku en échec (appel ${claudeCalls}) : ${err?.message ?? err}`);
        process.exit(3);
      }
    },
    whisperReady: () => false,
    transcribe: async () => {
      throw new Error('Whisper non disponible dans l’évaluation : copie transcript.json dans le dossier de la vidéo.');
    },
  };
  const t0 = Date.now();
  let lastStage = '';
  const onProgress = (p: VideoProgress): void => {
    if (p.log || p.stage !== lastStage || p.total) console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)} s] ${p.stage} · ${p.message}${p.total ? ` (${p.done ?? 0}/${p.total})` : ''}`);
    lastStage = p.stage;
  };
  console.log(`Vidéo ${id} · passe 1 : ${factsModel} · passe 2 : ${synthClaude ? 'Claude Haiku (repli ' + synthModel + ')' : synthModel}${think ? ' (réflexion)' : ''}${split ? ' (2 appels)' : ''} · vision : ${images ? visionEnv : 'aucune'} · demande : ${demande ?? 'aucune'}`);
  const abort = new AbortController();
  const callLog: { label: string; ms: number; prompt: number; out: number }[] = [];
  const baseProgress = onProgress;
  const progress = (p: VideoProgress): void => {
    baseProgress(p);
    const m = /^(faits|compléments) \d+\/\d+ · [^·]+· prompt (\d+)\/\d+ tok · réponse (\d+) tok · ([\d.]+) s/.exec(p.message);
    if (m) callLog.push({ label: m[1], prompt: Number(m[2]), out: Number(m[3]), ms: Number(m[4]) * 1000 });
    if (factsOnly && p.stage === 'synthese') abort.abort();
  };
  const notes = process.env.EVAL_NOTES_DIR ? notesFrom(process.env.EVAL_NOTES_DIR) : undefined;
  const analyzer = new VideoAnalyzer(host);
  let r: Awaited<ReturnType<VideoAnalyzer['analyze']>>;
  try {
    r = await analyzer.analyze(`https://www.youtube.com/watch?v=${id}`, { demande, images, think, split, notes, factsModel, synthesisModel: synthModel, synthClaude }, abort.signal, progress);
  } catch (err) {
    if (!(factsOnly && abort.signal.aborted)) throw err;
    reportRecall(callLog, (Date.now() - t0) / 1000);
    return;
  }
  const total = (Date.now() - t0) / 1000;
  if (synthClaude) console.log(`Appels à Claude Haiku : ${claudeCalls}`);

  const md = readFileSync(r.fichePath, 'utf8');
  console.log(`\nFiche : ${r.fichePath} (${md.length} car.) · durée totale ${total.toFixed(0)} s${r.cached ? ' (reprise du cache)' : ''}`);
  console.log('\nPasses (durée, tokens du prompt / de la réponse) :');
  for (const s of r.stats ?? []) console.log(`  ${s.pass} · ${s.model} · ${s.calls} appel(s) · ${(s.ms / 1000).toFixed(0)} s · prompt ${s.promptTokens} tok · réponse ${s.evalTokens} tok · num_ctx ${s.numCtx} · troncatures ${s.truncated}`);
  if (r.warnings.length) console.log(`\nAvertissements :\n${r.warnings.map((w) => `  - ${w}`).join('\n')}`);

  console.log('\nListe de référence (vérification automatique par mots-clés, à relire à la main) :');
  let score = 0;
  for (const [label, test] of checks) {
    const ok = test(md);
    if (ok) score++;
    console.log(`  ${ok ? 'OUI' : 'non'}  ${label}`);
  }
  const gen = md.split('\n').filter((l) => generic.test(l));
  console.log(`\nScore automatique : ${score}/9 · phrases génériques repérées : ${gen.length}${gen.length ? `\n${gen.map((l) => `  > ${l.trim().slice(0, 140)}`).join('\n')}` : ''}`);
  console.log('\nContrôles de qualité (automatiques) :');
  const quality = qualityChecks(md);
  for (const q of quality) console.log(`  ${q.ok ? 'OUI' : 'non'}  ${q.label}${!q.ok && q.detail ? `\n        > ${q.detail}` : ''}`);
  console.log(`Contrôles de qualité : ${quality.filter((q) => q.ok).length}/${quality.length}`);
  console.log('La note automatique ne remplace pas la relecture : compare chaque point à la fiche (chiffres exacts, aucune fausse affirmation) et note à la main.');
  console.log(`Sections :${(md.match(/^## .+$/gm) ?? []).join(' | ')}`);
  if (process.env.EVAL_OUT) {
    mkdirSync(dirname(process.env.EVAL_OUT), { recursive: true });
    copyFileSync(r.fichePath, process.env.EVAL_OUT);
    console.log(`Fiche copiée dans ${process.env.EVAL_OUT}`);
  }
  if (!existsSync(r.fichePath)) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Échec : ${err?.message ?? err}`);
  process.exit(1);
});
