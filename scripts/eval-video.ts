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
//   EVAL_THINK=1        réflexion activée pour la passe 2
//   EVAL_NOTES_DIR      dossier de notes .md de TEST : active la section « Pour ton projet » (recherche par mots-clés)
//   EVAL_TOOLS_DIR      dossier des outils (yt-dlp, ffmpeg) ; défaut : <APPDATA>/Hub IA/tools/video (lecture seule)
//   OLLAMA_URL          défaut http://127.0.0.1:11434
//   EVAL_OUT            fichier où copier la fiche obtenue
// Rien n'est écrit hors de HUB_DATA_DIR (et de EVAL_OUT) ; aucun appel à Claude.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { VideoAnalyzer, type VideoHost, type VideoProgress } from '../src/main/video';
import type { NoteHit } from '../src/main/video-facts';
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
  ['5. Les 6 indicateurs (15,2 min ; 8,85 % ; 0,61 % ; 2,68 % ; 46,1)', (t) => [/15[.,]2/, /8[.,]85/, /0[.,]61/, /2[.,]68/, /46[.,]1/].filter((r) => r.test(t)).length >= 4],
  ['6. Stand « suivre la prochaine mise à jour » (joueurs ×3, page d’accueil)', (t) => /(suivre|follow|notification)/i.test(t) && /(×\s?3|x\s?3|3\s?fois|triple|tripl)/i.test(t)],
  ['7. Mises à jour : « admin abuse », pic 15,3K, YouTubeurs, 1/semaine, week-end', (t) => /admin abuse/i.test(t) && /15[.,]3\s?k/i.test(t) && /(youtub|influen)/i.test(t)],
  ['8. Coûts et revenus (36K, 50–100K, 2M Creator Rewards, 13,48M ≈ 51K $)', (t) => [/36\s?k/i, /50\s?(?:à|-|–|to)\s?100\s?k/i, /2\s?m\b/i, /13[.,]48/, /51\s?k/i].filter((r) => r.test(t)).length >= 4],
  ['9. Prudence : sponsor Meshy, titre gonflé, biais du survivant, affirmation non vérifiée', (t) => /meshy/i.test(t) && /survivant/i.test(t) && /(titre|10\s?m)/i.test(t) && /(non prouv|non v[ée]rifi|aucune preuve|pas de preuve|algorithme)/i.test(t)],
];
const generic = /(persévér|il faut tester|faire de la pub|rester motivé|ne jamais abandonner|travailler dur)/i;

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
  console.log(`Vidéo ${id} · passe 1 : ${factsModel} · passe 2 : ${synthModel}${think ? ' (réflexion)' : ''} · vision : ${images ? visionEnv : 'aucune'} · demande : ${demande ?? 'aucune'}`);
  const notes = process.env.EVAL_NOTES_DIR ? notesFrom(process.env.EVAL_NOTES_DIR) : undefined;
  const analyzer = new VideoAnalyzer(host);
  const r = await analyzer.analyze(`https://www.youtube.com/watch?v=${id}`, { demande, images, think, notes, factsModel, synthesisModel: synthModel }, new AbortController().signal, onProgress);
  const total = (Date.now() - t0) / 1000;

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
  console.log(`Sections : ${(md.match(/^## .+$/gm) ?? []).join(' | ')}`);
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
