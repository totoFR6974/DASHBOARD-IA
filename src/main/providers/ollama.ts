// Connecteur Ollama : modèles locaux sur ta carte graphique, gratuits, illimités, rien ne sort du PC.
import { readFileSync, statSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ProviderInfo } from '../../shared/types';
import { CancelledError, type Provider, type RunContext, type RunResult } from './provider';

export class OllamaProvider implements Provider {
  readonly id = 'ollama';
  readonly name = 'Ollama (local)';

  constructor(private getUrl: () => string) {}

  private url(path: string): string {
    return `${this.getUrl().replace(/\/+$/, '')}${path}`;
  }

  async describe(): Promise<ProviderInfo> {
    const base = { id: this.id, name: this.name, kind: 'local' as const, keepsOwnHistory: false, usesWorkspace: false };
    try {
      const version = await fetchJson(this.url('/api/version'));
      const tags = await fetchJson(this.url('/api/tags'));
      const models: string[] = (tags.models ?? []).map((m: any) => m.name).sort();
      // Capacités de chaque modèle (vision…) : une requête /api/show par modèle, mémorisée par empreinte (digest).
      const digests = new Map<string, string>((tags.models ?? []).map((m: any) => [String(m.name), String(m.digest ?? '')]));
      const caps = await Promise.all(models.map((m) => this.capabilities(m, digests.get(m))));
      const visionModels = models.filter((_, i) => caps[i].includes('vision'));
      // Modèle par défaut : un modèle de texte (ni vision, ni embedding) s'il y en a un, sinon le premier.
      const textModel = models.find((_, i) => !caps[i].includes('vision') && !caps[i].includes('embedding') && (caps[i].length === 0 || caps[i].includes('completion')));
      return {
        ...base,
        available: models.length > 0,
        detail: models.length ? `v${version.version} · ${models.length} modèle(s)` : `v${version.version} · aucun modèle (ollama pull <modèle>)`,
        models,
        defaultModel: textModel ?? models[0],
        visionModels,
      };
    } catch (err: any) {
      return { ...base, available: false, detail: `Serveur injoignable (${err.message})`, models: [] };
    }
  }

  /** Cache des capacités : modèle → { empreinte, capacités }. */
  private caps = new Map<string, { digest: string; caps: string[] }>();

  /**
   * Capacités d'un modèle selon /api/show (« completion », « vision », « tools », « thinking »…).
   * Ollama ancien sans champ capabilities : on regarde s'il y a un projecteur d'images (projector_info / clip).
   */
  async capabilities(model: string, digest = ''): Promise<string[]> {
    const hit = this.caps.get(model);
    if (hit && (!digest || hit.digest === digest)) return hit.caps;
    try {
      const res = await fetch(this.url('/api/show'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const info: any = await res.json();
      let caps: string[] = Array.isArray(info.capabilities) ? info.capabilities.map(String) : [];
      if (!Array.isArray(info.capabilities)) {
        const families: string[] = Array.isArray(info.details?.families) ? info.details.families : [];
        if (info.projector_info || families.includes('clip') || families.includes('mllama')) caps = ['completion', 'vision'];
      }
      this.caps.set(model, { digest, caps });
      return caps;
    } catch {
      return [];
    }
  }

  /** Le modèle sait-il lire des images ? */
  async isVision(model: string): Promise<boolean> {
    return (await this.capabilities(model)).includes('vision');
  }

  async run(ctx: RunContext): Promise<RunResult> {
    if (!ctx.model) throw new Error('Aucun modèle Ollama choisi');
    // Images : seulement pour un modèle vision (sinon Ollama refuse la requête). Les plus récentes d'abord, dans la
    // limite de MAX_IMAGES par requête (une capture d'écran coûte déjà plusieurs centaines de tokens).
    const vision = await this.isVision(ctx.model);
    const all: { role: string; content: string; paths: string[] }[] = [
      ...ctx.history.map((m) => ({ role: m.role, content: m.content, paths: vision ? (m.images ?? []) : [] })),
      { role: 'user', content: ctx.prompt, paths: vision ? (ctx.images ?? []) : [] },
    ];
    let budget = MAX_IMAGES;
    const messages = all
      .reverse()
      .map((m) => {
        const images: string[] = [];
        for (const p of m.paths) {
          if (budget <= 0) break;
          const b64 = imageBase64(p);
          if (!b64) continue;
          images.push(b64);
          budget--;
        }
        return { role: m.role, content: m.content, ...(images.length ? { images } : {}) };
      })
      .reverse();
    const started = Date.now();
    let res: IncomingMessage;
    try {
      res = await postStream(
        this.url('/api/chat'),
        // Contexte TOUJOURS fixé par le hub : 8192 tokens (historique, consignes de l'agent, notes ; une capture d'écran
        // en coûte 1 000 à 2 500), plus si des fichiers sont joints (ctx.numCtx, 32k au plus). Sans ça, le réglage global
        // d'Ollama s'applique : poussé au maximum (curseur « Context length » à 256k), qwen3:14b réserve 40 960 tokens,
        // ne tient plus sur une carte de 16 Go et déborde sur le processeur et la RAM (lent, CPU à fond).
        // Même valeur à chaque message : le modèle n'est pas rechargé.
        JSON.stringify({
          model: ctx.model,
          messages,
          stream: true,
          options: { num_ctx: chatContextSize(ctx.numCtx) },
        }),
        ctx.signal,
      );
    } catch (err: any) {
      if (ctx.signal.aborted) throw new CancelledError();
      throw ollamaNetworkError(err, false);
    }
    if (!res.statusCode || res.statusCode >= 400) throw new Error(`Ollama a répondu ${res.statusCode} : ${await readAll(res).catch(() => '')}`);

    let output = '';
    let thinkingNoted = false;
    let usage: RunResult['usage'] = {};
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of res as AsyncIterable<Buffer>) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.error) throw new Error(msg.error);
          if (msg.message?.thinking && !thinkingNoted) {
            thinkingNoted = true;
            ctx.onActivity({ kind: 'info', text: 'Le modèle réfléchit avant de répondre…' });
          }
          const text: string = msg.message?.content ?? '';
          if (text) {
            output += text;
            ctx.onDelta(text);
          }
          if (msg.done) {
            usage = {
              durationMs: msg.total_duration ? Math.round(msg.total_duration / 1e6) : Date.now() - started,
              inputTokens: msg.prompt_eval_count,
              outputTokens: msg.eval_count,
            };
          }
        }
      }
    } catch (err: any) {
      if (ctx.signal.aborted) throw new CancelledError();
      throw isNetworkError(err) ? ollamaNetworkError(err, true) : err;
    }
    return { output, usage };
  }
}

/** Nombre maximal d'images envoyées dans une requête (historique compris). */
const MAX_IMAGES = 6;
/** Contexte demandé à chaque message (texte comme images) : tient sur la carte graphique avec un modèle 14B. */
export const DEFAULT_CTX = 8192;
/** Plafond (fichiers joints volumineux). */
export const MAX_CTX = 32768;

/** Taille de contexte envoyée à Ollama : au moins DEFAULT_CTX, plus si le hub l'a demandé, jamais au-delà de MAX_CTX. */
export function chatContextSize(requested?: number): number {
  return Math.min(MAX_CTX, Math.max(DEFAULT_CTX, requested ?? 0));
}
/** Taille maximale d'une image envoyée à Ollama. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Image PNG/JPEG lue en base64 (null si absente, trop grosse ou d'un autre format). */
function imageBase64(path: string): string | null {
  try {
    if (!/\.(png|jpe?g)$/i.test(path) || statSync(path).size > MAX_IMAGE_BYTES) return null;
    return readFileSync(path).toString('base64');
  } catch {
    return null;
  }
}

/** Test : reçoit le corps de chaque requête /api/chat (smoke). */
export const ollamaTestHooks: { onChatRequest?: (body: string) => void } = {};

/**
 * POST en flux vers Ollama, SANS délai côté client. Le fetch de Node abandonne si les en-têtes de la réponse
 * mettent plus de 5 minutes à arriver (« fetch failed ») : or Ollama ne répond qu'au premier mot, après le
 * chargement du modèle et la lecture du message, ce qui dépasse ce délai sur une petite carte graphique ou si le
 * modèle déborde sur le processeur. L'annulation passe par `signal` (bouton ■).
 */
function postStream(url: string, body: string, signal: AbortSignal): Promise<IncomingMessage> {
  ollamaTestHooks.onChatRequest?.(body);
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      u,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, signal },
      resolve,
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function readAll(res: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of res as AsyncIterable<Buffer>) text += chunk.toString('utf8');
  return text.slice(0, 2000);
}

const NETWORK_CODES = ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED'];

function errorCode(err: any): string {
  return String(err?.code ?? err?.cause?.code ?? '');
}

/** Erreur de connexion (et pas une erreur renvoyée par Ollama dans sa réponse). */
export function isNetworkError(err: any): boolean {
  const code = errorCode(err);
  return NETWORK_CODES.includes(code) || code.startsWith('UND_ERR') || /socket hang up|aborted|other side closed|fetch failed/i.test(String(err?.message ?? ''));
}

/**
 * Message clair selon la cause réelle (« fetch failed » seul ne dit rien). `midStream` : la connexion a été coupée
 * alors que la réponse arrivait déjà.
 */
export function ollamaNetworkError(err: any, midStream: boolean): Error {
  const code = errorCode(err);
  const raw = [code, err?.cause?.message ?? err?.message].filter(Boolean).join(' · ');
  let msg: string;
  if (code === 'ECONNREFUSED') msg = "Ollama ne répond plus (serveur arrêté ou redémarré). Relance Ollama, puis réessaie.";
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') msg = "adresse d'Ollama introuvable : vérifie l'adresse dans Réglages › IA.";
  else if (midStream || code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET' || /socket hang up|other side closed|aborted/i.test(raw))
    msg = "Ollama a coupé la connexion" + (midStream ? ' pendant la réponse' : '') + " : le modèle s'est sans doute arrêté (mémoire de la carte graphique insuffisante ?). Essaie un modèle plus petit, ou regarde le journal d'Ollama (server.log).";
  else msg = 'Ollama injoignable.';
  return new Error(`${msg}${raw ? ` (${raw})` : ''}`);
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
