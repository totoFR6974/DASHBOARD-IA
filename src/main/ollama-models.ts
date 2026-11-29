// Catalogue de modèles Ollama : modèles installés (taille, usage), espace disque, vérification d'un nom avant
// téléchargement (badge « tient dans ta carte graphique »), installation / mise à jour / suppression, affectation à un
// agent, et recherche de modèles GGUF sur Hugging Face (sans jeton). Le téléchargement lui-même est celui de
// l'assistant (Setup.pullModel) : un seul à la fois, progression en octets, annulation.
// Sans Electron (testable hors de l'appli). Ne lit JAMAIS ollama.com : la liste proposée est écrite à la main dans
// src/shared/ollama-catalog.ts.
import { statfs } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BIG_DOWNLOAD_BYTES,
  OLLAMA_CATALOG,
  estimateVramGb,
  fitFor,
  parseOllamaModelName,
  readablePullError,
  sameModel,
  type FitHardware,
} from '../shared/ollama-catalog';
import type {
  AgentRole,
  HfModelHit,
  HfQuant,
  InstalledOllamaModel,
  OllamaCatalogState,
  OllamaHardware,
  OllamaModelCheck,
  OllamaPullProgress,
  OllamaUseTarget,
  SetupProgress,
} from '../shared/types';
import { isLocalOllamaUrl } from './ollama-autostart';
import { detectAppleChip } from './platform';
import { detectGpu } from './setup';

const GB = 1024 ** 3;
/** OBSERVER_ID de workflows.ts (recopié : ce module ne dépend pas du moteur d'agents). */
const OBSERVER_ROLE_ID = 'observateur';

export interface OllamaModelsHost {
  ollamaUrl(): string;
  /** pullModel de l'assistant (un seul téléchargement Ollama à la fois, tous modules confondus). */
  pull(name: string, onProgress: (p: SetupProgress) => void): Promise<void>;
  busy(): boolean;
  cancel(): void;
  refreshProviders(): Promise<void>;
  emit(progress: OllamaPullProgress): void;
  /** Capacités d'un modèle (« vision », « embedding »…), selon /api/show. */
  capabilities(model: string, digest: string): Promise<string[]>;
  roles(): AgentRole[];
  plannerRoleId(): string;
  saveRoles(roles: AgentRole[], plannerRoleId: string): Promise<{ roles: AgentRole[]; plannerRoleId: string }>;
  /** Modèle d'embeddings réglé (recherche par le sens). */
  embedModel(): string;
}

interface Tag {
  name: string;
  size: number;
  digest: string;
  modifiedAt?: string;
}

const errMsg = (err: unknown) => String((err as any)?.message ?? err);

/** Statut d'Ollama (anglais) → texte français pour la barre de progression. */
function frStatus(status: string): string {
  const s = status.toLowerCase();
  if (s.includes('pulling manifest')) return 'Préparation…';
  if (s.startsWith('pulling')) return 'Téléchargement…';
  if (s.includes('verifying')) return 'Vérification du fichier…';
  if (s.includes('writing manifest') || s.includes('removing')) return 'Finalisation…';
  if (s === 'success') return 'Terminé';
  return status;
}

const HF_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Quantification d'un fichier GGUF d'après son chemin (Q4_K_M, IQ3_XXS, BF16…), ou null. */
export function quantOfGguf(path: string): string | null {
  const m = /(?:^|[-_./])((?:IQ|Q)\d(?:_[A-Z0-9]+)*|BF16|F16|F32)(?=$|[-_./])/i.exec(path.replace(/\.gguf$/i, ''));
  return m ? m[1].toUpperCase() : null;
}

export class OllamaModels {
  private hw: OllamaHardware | null = null;
  private current: { model: string; update: boolean; cancelled: boolean; progress: OllamaPullProgress } | null = null;

  /** hfBase : adresse de l'API Hugging Face (modifiable seulement pour les tests). */
  constructor(private host: OllamaModelsHost, private hfBase = 'https://huggingface.co') {}

  // ---------- Machine, Ollama, disque ----------

  hardware(): OllamaHardware {
    if (!this.hw) {
      const chip = detectAppleChip();
      this.hw = { chip, gpu: chip ? null : detectGpu(), ramGb: Math.round(totalmem() / GB) };
    }
    return this.hw;
  }

  private url(path: string): string {
    return `${this.host.ollamaUrl().replace(/\/+$/, '')}${path}`;
  }

  /** null = Ollama ne répond pas. */
  private async tags(): Promise<Tag[] | null> {
    try {
      const res = await fetch(this.url('/api/tags'), { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return null;
      const body = (await res.json()) as { models?: { name: string; size?: number; digest?: string; modified_at?: string }[] };
      return (body.models ?? []).map((m) => ({ name: String(m.name), size: Number(m.size) || 0, digest: String(m.digest ?? ''), modifiedAt: m.modified_at }));
    } catch {
      return null;
    }
  }

  /** Espace libre sur le disque des modèles (seulement si Ollama tourne sur ce PC), sinon undefined. */
  async freeDiskBytes(): Promise<number | undefined> {
    if (!isLocalOllamaUrl(this.host.ollamaUrl())) return undefined;
    let dir = process.env.OLLAMA_MODELS?.trim() || join(homedir(), '.ollama', 'models');
    // Le dossier n'existe pas encore avant le premier modèle : on remonte jusqu'à un dossier existant.
    for (let i = 0; i < 8 && !existsSync(dir); i++) dir = dirname(dir);
    try {
      const s = await statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return undefined;
    }
  }

  // ---------- État ----------

  async state(): Promise<OllamaCatalogState> {
    const [tags, free] = await Promise.all([this.tags(), this.freeDiskBytes()]);
    const installed = await this.describeInstalled(tags);
    const cur = this.current;
    return {
      running: tags !== null,
      installed,
      totalBytes: installed.reduce((s, m) => s + m.sizeBytes, 0),
      ...(free !== undefined ? { freeDiskBytes: free } : {}),
      hardware: this.hardware(),
      pulling: cur && (cur.progress.state === 'queued' || cur.progress.state === 'running') ? cur.progress : null,
    };
  }

  /** Modèles installés (du plus gros au plus petit) et état du serveur : sans disque ni machine, pour l'outil MCP lister_modeles. */
  async installedModels(): Promise<{ running: boolean; installed: InstalledOllamaModel[] }> {
    const tags = await this.tags();
    return { running: tags !== null, installed: await this.describeInstalled(tags) };
  }

  private async describeInstalled(tags: Tag[] | null): Promise<InstalledOllamaModel[]> {
    const roles = this.host.roles();
    const embed = this.host.embedModel();
    const installed: InstalledOllamaModel[] = [];
    for (const t of tags ?? []) {
      const caps = await this.host.capabilities(t.name, t.digest).catch(() => [] as string[]);
      const usedBy = roles.filter((r) => r.providerId === 'ollama' && r.model && sameModel(r.model, t.name)).map((r) => r.name);
      if (embed && sameModel(embed, t.name)) usedBy.push('Recherche par le sens');
      installed.push({
        name: t.name,
        sizeBytes: t.size,
        modifiedAt: t.modifiedAt,
        vision: caps.includes('vision'),
        embedding: caps.includes('embedding'),
        usedBy,
      });
    }
    installed.sort((a, b) => b.sizeBytes - a.sizeBytes);
    return installed;
  }

  // ---------- Vérification d'un nom ----------

  /**
   * Un nom est-il valide, déjà installé, de quelle taille, tient-il en mémoire vidéo ? `sizeBytes` : taille annoncée
   * par Hugging Face pour une quantification (sinon, pour un nom inconnu du catalogue, la taille reste inconnue).
   */
  async check(rawName: string, sizeBytes?: number): Promise<OllamaModelCheck> {
    const hw = this.hardware() as FitHardware;
    const parsed = parseOllamaModelName(rawName);
    if (!parsed.ok) {
      return { name: String(rawName ?? '').trim().slice(0, 200), valid: false, error: parsed.error, installed: false, fit: fitFor(null, hw), big: false, diskShort: false };
    }
    const [tags, free] = await Promise.all([this.tags(), this.freeDiskBytes()]);
    const inst = (tags ?? []).find((t) => sameModel(t.name, parsed.name));
    const cat = OLLAMA_CATALOG.find((m) => sameModel(m.name, parsed.name));
    let sizeGb: number | undefined;
    let need: number | null = null;
    let sizeSource: OllamaModelCheck['sizeSource'];
    if (cat) {
      sizeGb = cat.sizeGb;
      need = cat.vramGb;
      sizeSource = 'catalog';
    } else if (inst && inst.size > 0) {
      sizeGb = inst.size / 1e9;
      need = estimateVramGb(sizeGb);
      sizeSource = 'installed';
    } else if (Number.isFinite(sizeBytes) && (sizeBytes as number) > 0 && (sizeBytes as number) < 5e12) {
      sizeGb = (sizeBytes as number) / 1e9;
      need = estimateVramGb(sizeGb);
      sizeSource = 'huggingface';
    }
    const bytes = sizeGb !== undefined ? sizeGb * 1e9 : undefined;
    return {
      name: parsed.name,
      valid: true,
      kind: parsed.kind,
      installed: !!inst,
      ...(sizeGb !== undefined ? { sizeGb: Math.round(sizeGb * 100) / 100, sizeSource } : {}),
      fit: fitFor(need, hw),
      big: bytes !== undefined && bytes > BIG_DOWNLOAD_BYTES,
      diskShort: bytes !== undefined && free !== undefined && bytes > free,
    };
  }

  // ---------- Téléchargement ----------

  private publish(cur: NonNullable<OllamaModels['current']>, p: Partial<OllamaPullProgress> & Pick<OllamaPullProgress, 'state' | 'message'>): void {
    cur.progress = { model: cur.model, update: cur.update || undefined, ...p };
    this.host.emit(cur.progress);
  }

  /** Télécharge un modèle (ou le met à jour : même appel, Ollama ne retélécharge que ce qui a changé). */
  async pull(rawName: string, update = false): Promise<void> {
    const parsed = parseOllamaModelName(rawName);
    if (!parsed.ok) throw new Error(`Nom de modèle invalide : ${parsed.error}`);
    if (this.current) throw new Error('Un téléchargement de modèle est déjà en cours : attends sa fin ou annule-le.');
    const cur = { model: parsed.name, update: !!update, cancelled: false, progress: { model: parsed.name, state: 'queued', message: 'En attente…' } as OllamaPullProgress };
    this.current = cur;
    try {
      this.publish(cur, { state: 'queued', message: 'En attente…' });
      // Un autre téléchargement Ollama (assistant d'installation, module) est en cours : on attend son tour.
      while (this.host.busy() && !cur.cancelled) {
        this.publish(cur, { state: 'queued', message: 'En attente d’un autre téléchargement Ollama…' });
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (cur.cancelled) throw new Error('Téléchargement annulé');
      let last = 0;
      await this.host.pull(parsed.name, (p) => {
        if (p.state === 'running') {
          const now = Date.now();
          if (p.total && now - last < 300) return;
          last = now;
          this.publish(cur, { state: 'running', message: frStatus(p.message), completed: p.completed, total: p.total });
        }
      });
      this.publish(cur, { state: 'done', message: update ? `${parsed.name} est à jour.` : `${parsed.name} est installé.` });
      await this.host.refreshProviders().catch(() => undefined);
    } catch (err) {
      const message = cur.cancelled ? 'Téléchargement annulé' : readablePullError(errMsg(err), parsed.name);
      this.publish(cur, { state: 'error', message });
      throw new Error(message);
    } finally {
      this.current = null;
    }
  }

  cancel(): void {
    const cur = this.current;
    if (!cur) return;
    cur.cancelled = true;
    // Seulement si c'est NOTRE téléchargement qui tourne (sinon on couperait celui d'un autre module).
    if (cur.progress.state === 'running') this.host.cancel();
  }

  // ---------- Suppression ----------

  /** Supprime un modèle installé. Refuse un nom qui n'est pas dans la liste d'Ollama. */
  async remove(rawName: string): Promise<void> {
    const parsed = parseOllamaModelName(rawName);
    if (!parsed.ok) throw new Error(`Nom de modèle invalide : ${parsed.error}`);
    const tags = await this.tags();
    if (tags === null) throw new Error(readablePullError('fetch failed'));
    const t = tags.find((x) => sameModel(x.name, parsed.name));
    if (!t) throw new Error(`« ${parsed.name} » n’est pas installé.`);
    const res = await fetch(this.url('/api/delete'), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: t.name, name: t.name }),
      signal: AbortSignal.timeout(30000),
    }).catch((err) => {
      throw new Error(readablePullError(errMsg(err), t.name));
    });
    if (!res.ok && res.status !== 404) throw new Error(`Ollama a refusé la suppression de ${t.name} (${res.status}).`);
    // Les agents qui l'utilisaient reviennent au modèle par défaut (sinon ils pointeraient vers un modèle absent).
    const roles = this.host.roles();
    if (roles.some((r) => r.providerId === 'ollama' && r.model && sameModel(r.model, t.name))) {
      const next = roles.map((r) => {
        if (r.providerId === 'ollama' && r.model && sameModel(r.model, t.name)) {
          const { model: _gone, ...rest } = r;
          return rest;
        }
        return { ...r };
      });
      await this.host.saveRoles(next, this.host.plannerRoleId()).catch(() => undefined);
    }
    await this.host.refreshProviders().catch(() => undefined);
  }

  // ---------- Affectation à un agent ----------

  /** Affecte un modèle installé à un agent Ollama existant, ou crée un nouvel agent Ollama. */
  async use(rawName: string, target: OllamaUseTarget): Promise<{ roles: AgentRole[]; plannerRoleId: string }> {
    const parsed = parseOllamaModelName(rawName);
    if (!parsed.ok) throw new Error(`Nom de modèle invalide : ${parsed.error}`);
    const tags = await this.tags();
    if (tags === null) throw new Error(readablePullError('fetch failed'));
    const t = tags.find((x) => sameModel(x.name, parsed.name));
    if (!t) throw new Error(`« ${parsed.name} » n’est pas encore installé.`);
    const caps = await this.host.capabilities(t.name, t.digest).catch(() => [] as string[]);
    if (caps.includes('embedding')) throw new Error('Ce modèle sert à la recherche par le sens (embeddings) : il ne peut pas répondre à un agent.');
    const vision = caps.includes('vision');
    const roles = this.host.roles().map((r) => ({ ...r }));
    if ('roleId' in target) {
      const role = roles.find((r) => r.id === target.roleId);
      if (!role) throw new Error('Agent introuvable.');
      if (role.providerId !== 'ollama') throw new Error(`« ${role.name} » n’utilise pas Ollama : choisis un agent Ollama.`);
      if (role.id === OBSERVER_ROLE_ID && !vision) throw new Error('L’Observateur regarde des images : il lui faut un modèle « vision ». Celui-ci ne lit pas les images.');
      role.model = t.name;
    } else {
      const name = String(target?.newAgentName ?? '').trim().slice(0, 60);
      if (!name) throw new Error('Donne un nom au nouvel agent.');
      roles.push({
        id: '',
        name,
        description: vision
          ? `Agent local qui répond avec ${t.name}, un modèle qui lit aussi les images.`
          : `Agent local qui répond avec ${t.name}, sur ce PC, sans rien envoyer en ligne.`,
        providerId: 'ollama',
        model: t.name,
      });
    }
    return this.host.saveRoles(roles, this.host.plannerRoleId());
  }

  // ---------- Hugging Face (sans jeton) ----------

  private async hfJson(path: string): Promise<any> {
    let res: Response;
    try {
      res = await fetch(`${this.hfBase}${path}`, { signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' } });
    } catch (err) {
      if ((err as any)?.name === 'TimeoutError' || (err as any)?.name === 'AbortError') throw new Error('Hugging Face met trop de temps à répondre : réessaie dans un instant.');
      throw new Error('Hugging Face est injoignable : vérifie ta connexion à Internet.');
    }
    if (res.status === 404) throw new Error('Dépôt introuvable sur Hugging Face.');
    if (res.status === 401 || res.status === 403) throw new Error('Ce dépôt Hugging Face demande une autorisation : il n’est pas installable sans compte.');
    if (res.status === 429) throw new Error('Hugging Face limite les requêtes : réessaie dans une minute.');
    if (!res.ok) throw new Error(`Hugging Face a répondu une erreur (${res.status}) : réessaie plus tard.`);
    try {
      return await res.json();
    } catch {
      throw new Error('Réponse illisible de Hugging Face : réessaie plus tard.');
    }
  }

  /** Dépôts GGUF correspondant à la recherche, les plus téléchargés d'abord. */
  async searchHf(query: string): Promise<HfModelHit[]> {
    const q = String(query ?? '').trim().slice(0, 100);
    if (q.length < 2) throw new Error('Tape au moins 2 caractères pour chercher.');
    const list = await this.hfJson(`/api/models?search=${encodeURIComponent(q)}&filter=gguf&sort=downloads&direction=-1&limit=20`);
    if (!Array.isArray(list)) return [];
    const out: HfModelHit[] = [];
    for (const m of list) {
      const repo = String(m?.id ?? m?.modelId ?? '');
      if (!HF_REPO.test(repo) || m?.private === true || (m?.gated && m.gated !== false)) continue;
      out.push({ repo, downloads: Number(m.downloads) || 0, likes: Number(m.likes) || 0, ...(m.lastModified ?? m.createdAt ? { updatedAt: String(m.lastModified ?? m.createdAt) } : {}) });
    }
    return out;
  }

  /** Quantifications d'un dépôt (un fichier coupé en parties est regroupé), de la plus légère à la plus lourde. */
  async hfQuants(repo: string): Promise<HfQuant[]> {
    const r = String(repo ?? '').trim();
    if (!HF_REPO.test(r)) throw new Error('Nom de dépôt invalide (forme : auteur/dépôt).');
    const info = await this.hfJson(`/api/models/${r}?blobs=true`);
    if (info?.private === true || (info?.gated && info.gated !== false)) throw new Error('Ce dépôt Hugging Face demande une autorisation : il n’est pas installable sans compte.');
    const sizes = new Map<string, number>();
    for (const f of Array.isArray(info?.siblings) ? info.siblings : []) {
      const path = String(f?.rfilename ?? '');
      if (!/\.gguf$/i.test(path) || /mmproj|imatrix/i.test(path)) continue;
      const quant = quantOfGguf(path);
      if (!quant) continue;
      const size = Number(f?.lfs?.size ?? f?.size) || 0;
      sizes.set(quant, (sizes.get(quant) ?? 0) + size);
    }
    return [...sizes.entries()]
      .filter(([, size]) => size > 0)
      .map(([quant, sizeBytes]) => ({ quant, sizeBytes, name: `hf.co/${r}:${quant}` }))
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
  }
}
