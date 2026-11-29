// Vérifications de l'option « Synthèse finale par Claude Haiku » du module Vidéo (passe 2 seulement) :
// faux Ollama + FAUX Claude (scripts/fake-claude/fake-claude.mjs) : aucun vrai modèle, aucun quota.
// Appelé par selftest-video.ts (SELFTEST_ONLY=video, et test complet).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { ClaudeProvider } from './providers/claude';
import { VideoAnalyzer, type VideoHost, type VideoMeta } from './video';
import { SYNTH_SYSTEM } from './video-facts';
import { claudeSynthesizer } from './video-synth-claude';
import { VideoTools } from './video-tools';

type Check = (ok: boolean, label: string) => void;

interface FakeLogEntry {
  event?: string;
  scenario?: string;
  args?: { model?: string; tools?: string[] | null; strictMcp?: boolean; noSlash?: boolean; noPersist?: boolean; 'append-system-prompt'?: string; mcpConfig?: string[] };
  prompt?: string;
}

export async function testVideoClaude(check: Check, root: string): Promise<void> {
  const fake = resolve(process.cwd(), 'scripts', 'fake-claude', 'fake-claude.mjs');
  if (!existsSync(fake)) {
    check(false, `synthèse Claude : faux Claude introuvable (${fake}), tests lancés depuis la racine du projet ?`);
    return;
  }
  const synthPrompts: { prompt: string; system: string }[] = [];
  const kinds: string[] = [];
  const server = createServer((req, res) => {
    const send = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/tags') return send({ models: [] });
    if (req.url === '/api/ps') return send({ models: [{ name: 'faux-modele', size: 10e9, size_vram: 10e9, context_length: 16384 }] });
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw) as { messages: { role: string; content: string }[]; format?: { type?: string }; options: { num_ctx: number } };
      const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
      const prompt = body.messages.find((m) => m.role === 'user')?.content ?? '';
      let content = '';
      if (body.format?.type === 'object') {
        kinds.push('faits');
        const t = /Texte horodaté :\n\[([\d:]+)\]/.exec(prompt)?.[1] ?? '0:00';
        content = JSON.stringify({ faits: [{ t, type: 'chiffre', fait: `Le budget publicitaire est de 8 crédits par jour (partie ${t})`, valeurs: ['8 crédits par jour', '13,483 Robux'], importance: 5 }] });
      } else if (/Écris EXACTEMENT/.test(prompt)) {
        kinds.push('synthese');
        synthPrompts.push({ prompt, system });
        content = `${/Demande de l’utilisateur/.test(prompt) ? '## Réponse à ta demande\nOui, utile (rédigé par Ollama) : 8 crédits par jour [0:00].\n\n' : ''}## En 5 lignes\n- Budget de 8 crédits par jour, rédigé par Ollama [0:00]\n\n## Actions par étape\n### Pub\n- [ ] Régler le budget à 8 crédits par jour [0:00]\n\n## Prudence\n- Le sponsor n’est pas annoncé [0:00]`;
      } else kinds.push('autre');
      send({ message: { role: 'assistant', content }, prompt_eval_count: Math.ceil(prompt.length / 3), eval_count: 100, done_reason: 'stop' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  // Le faux Claude remplace le vrai (HUB_CLAUDE_BIN n'est lu que hors appli packagée) : variables remises en l'état à la fin.
  const saved = { bin: process.env.HUB_CLAUDE_BIN, scenario: process.env.HUB_FAKE_CLAUDE_SCENARIO, log: process.env.HUB_FAKE_CLAUDE_LOG };
  const logFile = join(root, 'fake-claude-video.jsonl');
  const entries = (): FakeLogEntry[] =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as FakeLogEntry)
          .filter((e) => e.event === 'start')
      : [];
  try {
    process.env.HUB_CLAUDE_BIN = fake;
    process.env.HUB_FAKE_CLAUDE_LOG = logFile;
    process.env.HUB_FAKE_CLAUDE_SCENARIO = 'video-synth';

    const vdir = join(root, 'videos-claude');
    const id = 'claudesynth';
    const dir = join(vdir, id);
    mkdirSync(dir, { recursive: true });
    const meta: VideoMeta = { id, source: `https://www.youtube.com/watch?v=${id}`, local: false, title: 'Vidéo de test', channel: 'Chaîne', duration: 660, description: 'Sponsor : un outil', chapters: [], subtitles: [], autoCaptions: [], language: 'en' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const paragraphs = Array.from({ length: 22 }, (_, i) => ({ start: i * 30, end: i * 30 + 29, text: `texte de la minute ${i} avec le budget de 8 crédits `.repeat(3) }));
    writeFileSync(join(dir, 'transcript.json'), JSON.stringify({ source: 'auto', lang: 'en', paragraphs }));

    const provider = new ClaudeProvider(() => '');
    let setting = false;
    const host: VideoHost = {
      tools: new VideoTools(join(root, 'tools-claude'), undefined, (b) => `/faux/${b}`),
      dir: vdir,
      ollamaUrl: () => `http://127.0.0.1:${port}`,
      visionModel: async () => null,
      writerModel: async () => 'faux-modele',
      synthesisClaude: () => setting,
      claudeSynthesis: claudeSynthesizer(() => provider, () => join(root, 'workspace-claude')),
      whisperReady: () => false,
      transcribe: async () => [],
    };
    const analyzer = new VideoAnalyzer(host);
    const ac = new AbortController();
    const url = meta.source;
    let progress: string[] = [];
    const onProgress = (p: { message: string }) => progress.push(p.message);

    // 1. Réglage décoché (défaut) : Ollama seul, aucun appel à Claude.
    const a1 = await analyzer.analyze(url, { images: false }, ac.signal, onProgress);
    check(entries().length === 0, 'synthèse Claude : réglage décoché par défaut → aucun appel à Claude');
    check(a1.markdown.includes('rédigé par Ollama') && existsSync(join(dir, 'fiche-sans-images.md')) && !progress.includes('Synthèse (Claude Haiku)'), 'synthèse Claude : décochée → synthèse d’Ollama, fiche sous le nom habituel');
    const factCalls = kinds.filter((k) => k === 'faits').length;
    const ollamaSynth1 = synthPrompts[synthPrompts.length - 1];

    // 2. Coché : passe 2 par Claude seulement (faits repris du cache), mêmes faits et même consigne.
    setting = true;
    progress = [];
    const a2 = await analyzer.analyze(url, { images: false }, ac.signal, onProgress);
    const e2 = entries();
    check(e2.length === 1 && e2[0].scenario === 'video-synth', `synthèse Claude : coché → un seul appel à Claude, pour la passe 2 (${e2.length})`);
    check(kinds.filter((k) => k === 'faits').length === factCalls && synthPrompts.length === 1, 'synthèse Claude : coché → la passe 1 reste à Ollama (faits en cache) et Ollama ne rédige plus la synthèse');
    check(e2[0]?.prompt === ollamaSynth1.prompt && e2[0]?.args?.['append-system-prompt'] === SYNTH_SYSTEM && ollamaSynth1.system === SYNTH_SYSTEM, 'synthèse Claude : exactement les mêmes faits et la même consigne que pour Ollama');
    check(e2[0]?.args?.model === 'haiku' && e2[0]?.args?.tools?.length === 1 && e2[0]?.args?.tools?.[0] === '' && e2[0]?.args?.strictMcp === true && e2[0]?.args?.noSlash === true && e2[0]?.args?.noPersist === true && !(e2[0]?.args?.mcpConfig ?? []).length, 'synthèse Claude : modèle haiku, aucun outil (--tools ""), aucun serveur MCP, ni commande, ni session gardée');
    check(progress.includes('Synthèse (Claude Haiku)'), 'synthèse Claude : la progression affiche « Synthèse (Claude Haiku) »');
    check(a2.markdown.includes('rédigé par le faux Claude') && a2.markdown.includes('## Chiffres clés') && a2.markdown.includes('13,483 Robux') && a2.warnings.length === 0, 'synthèse Claude : sortie de Claude reprise dans la fiche, qui passe par la même construction (chiffres clés du code)');
    check(existsSync(join(dir, 'fiche-sans-images-claude-haiku.md')) && a2.fichePath !== a1.fichePath && !a2.cached, 'synthèse Claude : cache distinct (modèle dans le nom de la fiche), fiche d’Ollama intacte');
    check((a2.stats ?? []).some((s) => /passe 2/.test(s.pass) && s.model === 'Claude Haiku' && s.calls === 1), 'synthèse Claude : statistiques de la passe 2 au nom de Claude Haiku');
    const a2b = await analyzer.analyze(url, { images: false }, ac.signal, onProgress);
    check(a2b.cached && entries().length === 1, 'synthèse Claude : même demande → fiche Claude reprise du cache, aucun nouvel appel');
    setting = false;
    const a2c = await analyzer.analyze(url, { images: false }, ac.signal, onProgress);
    check(a2c.cached && a2c.markdown.includes('rédigé par Ollama') && entries().length === 1, 'synthèse Claude : décocher → on retrouve la fiche d’Ollama du cache');

    // 3. Claude en échec : repli sur Ollama avec un avertissement, une seule tentative.
    setting = true;
    process.env.HUB_FAKE_CLAUDE_SCENARIO = 'crash';
    const before = entries().length;
    const synthBefore = synthPrompts.length;
    progress = [];
    const a3 = await analyzer.analyze(url, { images: false, demande: 'ces informations sont-elles utiles ?' }, ac.signal, onProgress);
    check(entries().length - before === 1, `synthèse Claude : Claude en erreur → un seul essai (${entries().length - before})`);
    check(synthPrompts.length - synthBefore >= 1 && a3.markdown.includes('rédigé par Ollama') && a3.markdown.includes('## Réponse à ta demande'), 'synthèse Claude : repli automatique sur le modèle Ollama');
    check(a3.warnings.some((w) => /Claude Haiku indisponible/.test(w)) && a3.markdown.includes('Claude Haiku indisponible') && progress.some((m) => /repli sur le modèle Ollama/.test(m)), 'synthèse Claude : avertissement dans la fiche et dans la progression');
    check(!a3.fichePath.includes('claude-haiku') && !existsSync(join(dir, `${a3.fichePath.split(/[\\/]/).pop()?.replace(/\.md$/, '')}-claude-haiku.md`)), 'synthèse Claude : une fiche de repli n’est pas rangée sous le nom « Claude Haiku »');

    // 4. Claude absent (programme introuvable) : même repli.
    process.env.HUB_CLAUDE_BIN = join(root, 'absent', 'claude-introuvable.mjs');
    const a4 = await analyzer.analyze(url, { images: false, demande: 'et sans Claude ?' }, ac.signal, onProgress);
    check(a4.markdown.includes('rédigé par Ollama') && a4.warnings.some((w) => /Claude Haiku indisponible/.test(w)), 'synthèse Claude : Claude absent → repli sur Ollama avec avertissement');
    process.env.HUB_CLAUDE_BIN = fake;

    // 5. Surcharge par l'option d'analyse (évaluation) : prioritaire sur le réglage.
    process.env.HUB_FAKE_CLAUDE_SCENARIO = 'video-synth';
    setting = true;
    const n5 = entries().length;
    await analyzer.analyze(url, { images: false, demande: 'sans Claude malgré le réglage', synthClaude: false }, ac.signal, onProgress);
    check(entries().length === n5, 'synthèse Claude : synthClaude:false l’emporte sur le réglage');
  } finally {
    for (const [k, v] of [['HUB_CLAUDE_BIN', saved.bin], ['HUB_FAKE_CLAUDE_SCENARIO', saved.scenario], ['HUB_FAKE_CLAUDE_LOG', saved.log]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.close();
  }
}
