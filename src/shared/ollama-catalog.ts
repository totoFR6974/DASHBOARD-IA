// Catalogue de modèles Ollama proposés dans « Ajouter un modèle Ollama », et règles qui vont avec :
// validation stricte du nom (forme Ollama et forme Hugging Face « hf.co/… »), estimation « tient dans ma carte
// graphique », messages d'erreur lisibles. Données et fonctions pures : aucun accès réseau ni disque ici
// (utilisable côté appli, côté fenêtre et dans les tests).
//
// LA LISTE EST ÉCRITE À LA MAIN. L'appli ne va JAMAIS lire ollama.com pour la construire : pour la mettre à jour,
// vérifier un tag sur https://ollama.com/library/<modèle>/tags, puis modifier OLLAMA_CATALOG ci-dessous.
// Dernière vérification des tags, tailles, contextes et licences : novembre 2026.
//  - sizeGb : taille du téléchargement annoncée par ollama.com (Go décimaux, comme sur le site).
//  - vramGb : mémoire vidéo approximative pour le faire tourner avec un contexte de quelques milliers de tokens
//    (taille du fichier + cache de contexte + marge ; un très long contexte en demande davantage).
//  - Licences relevées sur la page du modèle et sur Hugging Face. Exclus volontairement : modèles à restriction
//    géographique ou de licence peu claire, et les modèles « cloud » (ils ne tournent pas sur ce PC).

export type CatalogGroupId = 'discussion' | 'code' | 'vision' | 'small' | 'reasoning';

export interface CatalogGroup {
  id: CatalogGroupId;
  label: string;
  hint: string;
}

export interface CatalogModel {
  /** Nom exact à passer à Ollama, tag compris. */
  name: string;
  group: CatalogGroupId;
  /** Taille du téléchargement (Go décimaux). */
  sizeGb: number;
  /** Mémoire vidéo approximative nécessaire (Go). */
  vramGb: number;
  /** Description courte, en français. */
  description: string;
  /** Contexte maximal, en milliers de tokens. */
  contextK: number;
  vision?: boolean;
  tools?: boolean;
  thinking?: boolean;
  license: string;
}

export const OLLAMA_CATALOG_GROUPS: CatalogGroup[] = [
  { id: 'discussion', label: 'Discussion', hint: 'Pour converser, rédiger, résumer, traduire.' },
  { id: 'code', label: 'Code', hint: 'Pour écrire et relire du code.' },
  { id: 'vision', label: 'Vision (images)', hint: 'Pour lire une capture d’écran ou décrire une image.' },
  { id: 'small', label: 'Petits et rapides', hint: 'Pour un PC modeste : rapides, peu gourmands.' },
  { id: 'reasoning', label: 'Raisonnement', hint: 'Pour les problèmes qui demandent de réfléchir (plus lents).' },
];

export const OLLAMA_CATALOG: CatalogModel[] = [
  // ----- Discussion -----
  {
    name: 'qwen3:8b',
    group: 'discussion',
    sizeGb: 5.2,
    vramGb: 6.5,
    contextK: 40,
    tools: true,
    thinking: true,
    license: 'Apache 2.0',
    description: 'Le bon compromis pour discuter en français : réponses soignées, utilise des outils, peut réfléchir avant de répondre.',
  },
  {
    name: 'qwen3:14b',
    group: 'discussion',
    sizeGb: 9.3,
    vramGb: 11,
    contextK: 40,
    tools: true,
    thinking: true,
    license: 'Apache 2.0',
    description: 'Version plus grande de Qwen3 : meilleure compréhension et rédaction, pour une carte graphique de 12 Go ou plus.',
  },
  {
    name: 'gemma3:12b',
    group: 'discussion',
    sizeGb: 8.2,
    vramGb: 10,
    contextK: 128,
    vision: true,
    license: 'Licence Gemma (Google)',
    description: 'Modèle de Google, très bon en langues, lit aussi les images, contexte très long (128 000 tokens).',
  },
  {
    name: 'llama3.1:8b',
    group: 'discussion',
    sizeGb: 4.9,
    vramGb: 6,
    contextK: 128,
    tools: true,
    license: 'Llama 3.1 Community (Meta)',
    description: 'Valeur sûre de Meta, polyvalente, utilise des outils, contexte long. Un peu moins à l’aise en français que Qwen3.',
  },
  {
    name: 'gpt-oss:20b',
    group: 'discussion',
    sizeGb: 14,
    vramGb: 15,
    contextK: 128,
    tools: true,
    thinking: true,
    license: 'Apache 2.0',
    description: 'Modèle ouvert d’OpenAI : raisonne et utilise des outils. Gros : demande une carte de 16 Go.',
  },

  // ----- Code -----
  {
    name: 'qwen3-coder:30b',
    group: 'code',
    sizeGb: 19,
    vramGb: 22,
    contextK: 256,
    tools: true,
    license: 'Apache 2.0',
    description: 'Le plus compétent ici pour programmer, avec un contexte de 256 000 tokens. Très gourmand : carte de 24 Go.',
  },
  {
    name: 'qwen2.5-coder:7b',
    group: 'code',
    sizeGb: 4.7,
    vramGb: 6,
    contextK: 32,
    tools: true,
    license: 'Apache 2.0',
    description: 'Un bon assistant de code léger : complète, explique et corrige des fonctions sur une carte modeste.',
  },
  {
    name: 'devstral:24b',
    group: 'code',
    sizeGb: 14,
    vramGb: 16.5,
    contextK: 128,
    tools: true,
    license: 'Apache 2.0',
    description: 'Conçu pour travailler comme un agent de développement : lit un projet, édite plusieurs fichiers.',
  },

  // ----- Vision -----
  {
    name: 'qwen3-vl:4b-instruct',
    group: 'vision',
    sizeGb: 3.3,
    vramGb: 4.5,
    contextK: 256,
    vision: true,
    tools: true,
    license: 'Apache 2.0',
    description: 'Lit les captures d’écran et le texte des images, sans phase de réflexion (réponse directe). Léger.',
  },
  {
    name: 'qwen3-vl:8b-instruct',
    group: 'vision',
    sizeGb: 6.2,
    vramGb: 7.5,
    contextK: 256,
    vision: true,
    tools: true,
    license: 'Apache 2.0',
    description: 'Même famille en plus grand : lit mieux le texte et les petits détails. Celui que conseille l’assistant d’installation.',
  },
  {
    name: 'gemma3:4b',
    group: 'vision',
    sizeGb: 3.4,
    vramGb: 4.5,
    contextK: 128,
    vision: true,
    license: 'Licence Gemma (Google)',
    description: 'Petit modèle de Google qui décrit les images et converse bien en français.',
  },
  {
    name: 'ministral-3:8b',
    group: 'vision',
    sizeGb: 6.0,
    vramGb: 7.5,
    contextK: 256,
    vision: true,
    tools: true,
    license: 'Apache 2.0',
    description: 'Modèle de Mistral : voit les images, utilise des outils, bon en français.',
  },

  // ----- Petits et rapides -----
  {
    name: 'qwen3:1.7b',
    group: 'small',
    sizeGb: 1.4,
    vramGb: 2.5,
    contextK: 40,
    tools: true,
    thinking: true,
    license: 'Apache 2.0',
    description: 'Minuscule et très rapide, même sans carte graphique. Pour des réponses simples.',
  },
  {
    name: 'qwen3:4b',
    group: 'small',
    sizeGb: 2.5,
    vramGb: 3.5,
    contextK: 256,
    tools: true,
    thinking: true,
    license: 'Apache 2.0',
    description: 'Étonnamment capable pour sa taille, contexte de 256 000 tokens. Un excellent choix pour un PC modeste.',
  },
  {
    name: 'llama3.2:3b',
    group: 'small',
    sizeGb: 2.0,
    vramGb: 3,
    contextK: 128,
    tools: true,
    license: 'Llama 3.2 Community (Meta)',
    description: 'Petit modèle de Meta, rapide, utilise des outils. Bon pour des tâches courtes.',
  },
  {
    name: 'phi4-mini:3.8b',
    group: 'small',
    sizeGb: 2.5,
    vramGb: 3.5,
    contextK: 128,
    tools: true,
    license: 'MIT',
    description: 'Petit modèle de Microsoft, bon en logique et en maths, utilise des outils. Meilleur en anglais.',
  },
  {
    name: 'granite4:micro',
    group: 'small',
    sizeGb: 2.1,
    vramGb: 3,
    contextK: 128,
    tools: true,
    license: 'Apache 2.0',
    description: 'Petit modèle d’IBM pensé pour les outils et les tâches d’entreprise (extraction, résumés).',
  },

  // ----- Raisonnement -----
  {
    name: 'deepseek-r1:8b',
    group: 'reasoning',
    sizeGb: 5.2,
    vramGb: 6.5,
    contextK: 128,
    thinking: true,
    license: 'MIT',
    description: 'Réfléchit longuement avant de répondre : maths, logique, problèmes à étapes. Plus lent à répondre.',
  },
  {
    name: 'deepseek-r1:14b',
    group: 'reasoning',
    sizeGb: 9.0,
    vramGb: 11,
    contextK: 128,
    thinking: true,
    license: 'MIT',
    description: 'Raisonnement plus solide que la version 8B, pour une carte de 12 Go ou plus.',
  },
  {
    name: 'phi4-reasoning:14b',
    group: 'reasoning',
    sizeGb: 11,
    vramGb: 13,
    contextK: 32,
    thinking: true,
    license: 'MIT',
    description: 'Modèle de Microsoft entraîné à raisonner étape par étape (maths, sciences, code). Surtout en anglais.',
  },
];

// ---------------------------------------------------------------------------------------------------------
// Validation du nom
// ---------------------------------------------------------------------------------------------------------

/** Au-delà de cette taille (octets), on demande confirmation avant de télécharger. */
export const BIG_DOWNLOAD_BYTES = 20e9;

export type ParsedModelName = { ok: true; name: string; kind: 'ollama' | 'hf' } | { ok: false; error: string };

const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_NAME = 200;
const MAX_TAG = 128;

/**
 * Valide et normalise un nom de modèle. Deux formes seulement :
 *  - Ollama : `[espace/]nom[:tag]` (ex. `qwen3:8b`, `library/qwen3:8b`, `utilisateur/mon-modele:latest`),
 *    mis en minuscules ;
 *  - Hugging Face : `hf.co/<auteur>/<dépôt>[:quantification]` (ex. `hf.co/bartowski/Llama-3.2-1B-Instruct-GGUF:Q4_K_M`).
 * Tout le reste est refusé : autre site, espaces, caractères de commande, `..`, plusieurs « : »,
 * et les modèles « cloud » (hébergés chez Ollama, pas sur ce PC).
 */
export function parseOllamaModelName(input: unknown): ParsedModelName {
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, error: 'Indique un nom de modèle, par exemple qwen3:8b.' };
  if (raw.length > MAX_NAME) return { ok: false, error: 'Ce nom est trop long.' };
  if (/\s/.test(raw)) return { ok: false, error: 'Un nom de modèle ne contient ni espace ni retour à la ligne.' };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.includes('\\')) {
    return { ok: false, error: 'Indique seulement le nom du modèle (ex. qwen3:8b), pas une adresse web.' };
  }
  if (raw.includes('..') || raw.startsWith('/') || raw.endsWith('/')) return { ok: false, error: 'Nom de modèle invalide : pas de « .. », et pas de « / » au début ou à la fin.' };
  const colon = raw.indexOf(':');
  if (colon >= 0 && raw.indexOf(':', colon + 1) >= 0) return { ok: false, error: 'Nom de modèle invalide : un seul « : » est permis (nom:tag).' };
  const path = colon >= 0 ? raw.slice(0, colon) : raw;
  const tag = colon >= 0 ? raw.slice(colon + 1) : '';
  if (colon >= 0 && !tag) return { ok: false, error: 'Il manque le tag après « : » (ex. qwen3:8b).' };
  if (tag.length > MAX_TAG) return { ok: false, error: 'Le tag est trop long.' };
  if (tag && !SEGMENT.test(tag)) return { ok: false, error: 'Le tag contient des caractères non permis (lettres, chiffres, « . », « _ » et « - » seulement).' };
  const parts = path.split('/');
  if (parts.some((p) => !SEGMENT.test(p))) return { ok: false, error: 'Nom de modèle invalide : lettres, chiffres, « . », « _ » et « - » seulement.' };

  const hf = parts[0].toLowerCase() === 'hf.co';
  if (hf) {
    if (parts.length !== 3) return { ok: false, error: 'Pour Hugging Face, la forme est hf.co/auteur/dépôt:quantification (ex. hf.co/bartowski/Llama-3.2-1B-Instruct-GGUF:Q4_K_M).' };
    // Hugging Face distingue les majuscules dans le nom du dépôt : on les garde telles quelles.
    return { ok: true, kind: 'hf', name: `hf.co/${parts[1]}/${parts[2]}${tag ? `:${tag}` : ''}` };
  }
  if (parts.length > 2) return { ok: false, error: 'Nom de modèle invalide. Pour un modèle Hugging Face, commence par hf.co/.' };
  // Un seul segment « avec un point » (ex. evil.com) mais deux segments au total = espace de noms : OK seulement sans point.
  if (parts.length === 2 && parts[0].includes('.')) {
    return { ok: false, error: 'Les modèles d’un autre site ne sont pas pris en charge (seulement ollama.com et hf.co).' };
  }
  const lower = raw.toLowerCase();
  if (/(^|[:/_-])cloud$/.test(lower)) {
    return { ok: false, error: 'Les modèles « cloud » tournent sur les serveurs d’Ollama, pas sur ce PC : ils ne sont pas proposés ici.' };
  }
  return { ok: true, kind: 'ollama', name: lower };
}

export function isValidOllamaModelName(input: unknown): boolean {
  return parseOllamaModelName(input).ok;
}

/** Ce nom (ou son équivalent « :latest ») figure-t-il dans la liste donnée ? */
export function sameModel(a: string, b: string): boolean {
  const norm = (n: string) => {
    const s = n.trim();
    const lower = s.toLowerCase().startsWith('hf.co/') ? s : s.toLowerCase();
    const bare = lower.replace(/^library\//, '');
    return bare.includes(':') ? bare : `${bare}:latest`;
  };
  return norm(a) === norm(b);
}

// ---------------------------------------------------------------------------------------------------------
// « Tient dans ma carte graphique ? »
// ---------------------------------------------------------------------------------------------------------

export interface FitHardware {
  /** Carte NVIDIA détectée (nvidia-smi), sinon null. */
  gpu: { name: string; vramGb: number } | null;
  /** Mac Apple Silicon : mémoire unifiée. */
  chip: { name: string; memoryGb: number } | null;
  ramGb: number;
}

export type FitLevel = 'fits' | 'tight' | 'cpu' | 'toobig' | 'unknown';

export interface Fit {
  level: FitLevel;
  /** Libellé court du badge. */
  label: string;
  /** Phrase d'explication (info-bulle). */
  detail: string;
}

/** Mémoire vidéo approximative d'après la taille d'un téléchargement (fichier + cache de contexte + marge). */
export function estimateVramGb(sizeGb: number): number {
  return Math.round((sizeGb * 1.12 + 0.6) * 10) / 10;
}

/** Nombre en Go avec virgule française : 5,2 Go ; moins d'un Go : « 271 Mo ». */
export function fmtGb(gb: number): string {
  if (!Number.isFinite(gb) || gb <= 0) return '0 Mo';
  if (gb < 1) return `${Math.round(gb * 1000)} Mo`;
  const v = gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10;
  return `${String(v).replace('.', ',')} Go`;
}

/**
 * Le modèle tient-il en mémoire vidéo ? needGb = mémoire estimée (null = on ne sait pas).
 *  - NVIDIA (Windows/Linux) : « tient » jusqu'à 95 % de la VRAM ; « juste » jusqu'à 1,5 fois la VRAM si la RAM
 *    suit (Ollama déborde alors sur le processeur, plus lent) ; au-delà « trop gros ».
 *  - Mac (mémoire unifiée) : seule une part de la mémoire sert au GPU (environ 62 %) ; « juste » jusqu'à 85 %.
 *  - Pas de carte NVIDIA détectée : le modèle tourne sur le processeur, tant que la RAM suffit.
 */
export function fitFor(needGb: number | null, hw: FitHardware): Fit {
  if (needGb === null || !Number.isFinite(needGb) || needGb <= 0) {
    return { level: 'unknown', label: 'taille inconnue', detail: 'La taille de ce modèle n’est pas connue : impossible de dire s’il tient dans ta carte graphique.' };
  }
  const need = fmtGb(needGb);
  if (hw.chip) {
    const mem = hw.chip.memoryGb;
    if (needGb <= mem * 0.62) return { level: 'fits', label: 'tient en VRAM', detail: `Besoin d’environ ${need} ; ${hw.chip.name} a ${mem} Go de mémoire unifiée : il tient.` };
    if (needGb <= mem * 0.85) {
      return { level: 'tight', label: 'juste (plus lent)', detail: `Besoin d’environ ${need} sur ${mem} Go de mémoire unifiée : ça passe de justesse, le Mac risque de ralentir.` };
    }
    return { level: 'toobig', label: 'trop gros pour ce PC', detail: `Besoin d’environ ${need} : trop pour ${mem} Go de mémoire unifiée.` };
  }
  if (hw.gpu) {
    const vram = hw.gpu.vramGb;
    if (needGb <= vram * 0.95) return { level: 'fits', label: 'tient en VRAM', detail: `Besoin d’environ ${need} ; ta carte (${hw.gpu.name}) a ${vram} Go : il tient en entier, réponses rapides.` };
    if (needGb <= vram * 1.5 && needGb <= hw.ramGb * 0.8) {
      return { level: 'tight', label: 'juste (débordera un peu sur le processeur, plus lent)', detail: `Besoin d’environ ${need} pour ${vram} Go de mémoire vidéo : une partie du modèle tournera sur le processeur, nettement plus lentement.` };
    }
    return { level: 'toobig', label: 'trop gros pour ce PC', detail: `Besoin d’environ ${need} : trop pour ${vram} Go de mémoire vidéo et ${hw.ramGb} Go de RAM.` };
  }
  if (needGb <= hw.ramGb * 0.7) {
    return { level: 'cpu', label: 'processeur seulement (lent)', detail: `Aucune carte NVIDIA détectée : ce modèle (environ ${need}) tournerait sur le processeur, avec ${hw.ramGb} Go de RAM. Possible, mais lent.` };
  }
  return { level: 'toobig', label: 'trop gros pour ce PC', detail: `Besoin d’environ ${need} : trop pour ${hw.ramGb} Go de RAM, sans carte graphique NVIDIA détectée.` };
}

// ---------------------------------------------------------------------------------------------------------
// Messages d'erreur
// ---------------------------------------------------------------------------------------------------------

/**
 * Traduit une erreur technique d'Ollama (ou du réseau) en message clair en français.
 * `model` : nom demandé, pour le citer. Un message déjà en français et clair est laissé tel quel.
 */
export function readablePullError(message: string, model = ''): string {
  const m = String(message ?? '').trim();
  const who = model ? `« ${model} »` : 'ce modèle';
  if (!m) return 'Le téléchargement a échoué.';
  if (/annul/i.test(m)) return m;
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|EAI_AGAIN|connect ECONN|Failed to fetch|UND_ERR_CONNECT/i.test(m) && !/registry|ollama\.com/i.test(m)) {
    return 'Ollama ne répond pas. Il est probablement arrêté : lance-le (ou relance le hub), puis réessaie.';
  }
  if (/ENOSPC|no space left|not enough (disk )?space|disk (is )?full|espace disque/i.test(m)) {
    return 'Le disque est plein : libère de la place (ou supprime un modèle installé), puis réessaie.';
  }
  if (/file does not exist|manifest.*(not found|unknown)|not found|\b404\b|model.*does not exist|pull model manifest/i.test(m)) {
    return `Modèle ${who} introuvable : vérifie l’orthographe et le tag (liste sur ollama.com/library). Pour Hugging Face : hf.co/auteur/dépôt:quantification.`;
  }
  if (/unauthorized|forbidden|\b40[13]\b|gated|access denied/i.test(m)) {
    return `Accès refusé pour ${who} : ce modèle demande une autorisation (dépôt privé ou soumis à conditions).`;
  }
  if (/invalid (model )?name|invalid model|bad request|\b400\b/i.test(m)) {
    return `Ollama ne reconnaît pas le nom ${who}. Vérifie la forme : nom:tag, ou hf.co/auteur/dépôt:quantification.`;
  }
  if (/digest mismatch|unexpected EOF|corrupt/i.test(m)) {
    return 'Le fichier téléchargé est incomplet ou corrompu : réessaie (le téléchargement reprend où il s’était arrêté).';
  }
  if (/ETIMEDOUT|timed? ?out|ECONNRESET|socket hang up|terminated|network/i.test(m)) {
    return 'La connexion a été interrompue (réseau ou serveur lent) : réessaie, le téléchargement reprend où il s’était arrêté.';
  }
  if (/ollama a répondu 5\d\d|\b50\d\b/i.test(m)) return `Ollama a rencontré une erreur interne (${m}). Réessaie ; si ça persiste, redémarre Ollama.`;
  return m;
}
