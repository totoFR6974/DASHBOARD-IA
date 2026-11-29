// Synthèse vidéo (passe 2) par Claude Haiku, en option (réglage « Synthèse finale par Claude Haiku », décochée par défaut).
// Seule la passe 2 passe par Claude : la passe 1 (faits) et la lecture des images restent toujours locales (Ollama).
// Claude reçoit exactement les mêmes faits et la même consigne qu'Ollama, SANS outil, et répond une seule fois ; sa
// sortie traverse ensuite les mêmes garde-fous du code. En cas d'absence ou d'erreur de Claude : repli sur Ollama.
import { mkdirSync } from 'node:fs';
import type { Provider } from './providers/provider';
import type { PassStat } from './video';

/** Modèle Claude demandé (alias de Claude Code). */
export const CLAUDE_SYNTH_MODEL = 'haiku';
/** Nom affiché (progression, statistiques). */
export const CLAUDE_SYNTH_LABEL = 'Claude Haiku';
/** Suffixe du nom de la fiche en cache : une fiche faite par Claude ne remplace pas celle d'Ollama (et inversement). */
export const CLAUDE_SYNTH_CACHE_TAG = 'claude-haiku';
/** Passe concernée (nom de la passe dans les statistiques de video.ts). */
const SYNTH_PASS = 'passe 2 (synthèse)';

export interface ClaudeSynthReply {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** Un appel à Claude : consigne système + prompt, une seule réponse. */
export type ClaudeSynth = (req: { system?: string; prompt: string; signal: AbortSignal; timeoutMs: number }) => Promise<ClaudeSynthReply>;

/** Branche l'appel sur le connecteur Claude Code du hub (mêmes lancement, chemin et faux CLI de test que les agents Claude). */
export function claudeSynthesizer(getProvider: () => Provider | undefined, cwd: () => string): ClaudeSynth {
  return async (req) => {
    const provider = getProvider();
    if (!provider) throw new Error('Claude Code n’est pas disponible');
    const dir = cwd();
    mkdirSync(dir, { recursive: true });
    const r = await provider.run({
      prompt: req.prompt,
      systemAppend: req.system,
      model: CLAUDE_SYNTH_MODEL,
      history: [],
      cwd: dir,
      permission: 'default',
      noTools: true,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(req.timeoutMs)]),
      onDelta: () => {},
      onActivity: () => {},
    });
    return { text: r.output ?? '', inputTokens: r.usage?.inputTokens, outputTokens: r.usage?.outputTokens };
  };
}

/** État de l'option pendant une analyse. */
export interface ClaudeSynthState {
  run: ClaudeSynth;
  /** Claude a échoué : la suite de l'analyse reste sur Ollama. */
  failed: boolean;
}

/** Ce dont l'appel a besoin du contexte de l'analyse (sous-ensemble de Ctx, video.ts). */
export interface ClaudeSynthCtx {
  claude?: ClaudeSynthState;
  signal: AbortSignal;
  onProgress: (p: { stage: 'synthese'; message: string; log?: boolean }) => void;
  warnings: string[];
  usage: Map<string, PassStat>;
}

/**
 * Appel de la passe 2 par Claude Haiku. Renvoie la réponse au format de llm() (video.ts), ou null pour que l'appelant
 * utilise Ollama : option désactivée, autre passe, ou Claude en échec (avertissement ajouté à la fiche, une seule fois).
 */
export async function claudeSynthesisCall(
  ctx: ClaudeSynthCtx,
  o: { pass: string; system?: string; prompt: string; timeoutMs: number },
): Promise<{ text: string; promptTokens: number; evalTokens: number; numCtx: number } | null> {
  const st = ctx.claude;
  if (!st || st.failed || o.pass !== SYNTH_PASS) return null;
  ctx.onProgress({ stage: 'synthese', message: `Synthèse (${CLAUDE_SYNTH_LABEL})`, log: true });
  const t0 = Date.now();
  try {
    const r = await st.run({ system: o.system, prompt: o.prompt, signal: ctx.signal, timeoutMs: o.timeoutMs });
    const text = r.text.trim();
    if (!text) throw new Error('réponse vide');
    const stat = ctx.usage.get(o.pass) ?? { pass: o.pass, model: CLAUDE_SYNTH_LABEL, calls: 0, promptTokens: 0, evalTokens: 0, ms: 0, numCtx: 0, truncated: 0 };
    stat.calls += 1;
    stat.promptTokens += r.inputTokens ?? 0;
    stat.evalTokens += r.outputTokens ?? 0;
    stat.ms += Date.now() - t0;
    ctx.usage.set(o.pass, stat);
    return { text, promptTokens: r.inputTokens ?? 0, evalTokens: r.outputTokens ?? 0, numCtx: 0 };
  } catch (err: any) {
    if (ctx.signal.aborted) throw new Error('Analyse annulée');
    st.failed = true;
    const why = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200);
    ctx.warnings.push(`${CLAUDE_SYNTH_LABEL} indisponible (${why}) : la synthèse a été faite par le modèle Ollama.`);
    ctx.onProgress({ stage: 'synthese', message: `${CLAUDE_SYNTH_LABEL} indisponible (${why}) : repli sur le modèle Ollama.`, log: true });
    return null;
  }
}
