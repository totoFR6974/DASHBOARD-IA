// Outils MCP « lister_modeles » et « lancer_workflow » : inventaire des modèles locaux (Ollama, images ComfyUI) et
// lancement d'un workflow d'images précis. Ici : seulement les types, le texte rendu à Claude et la validation des
// paramètres (aucune dépendance à Electron ni au hub : testable hors ligne). L'exécution passe par Hub.delegate.
//
// « Workflow » d'images = préréglage ComfyUI (modèle + graphe de génération, voir image-models.ts) : son nom est l'id du
// préréglage. Le modèle fait partie du workflow, il n'est donc pas un paramètre libre (voir parseWorkflowArgs).
import { DEFAULT_IMAGE_SIZE } from './image-models';

export type InventoryType = 'ollama' | 'images' | 'workflows' | 'tout';
export const INVENTORY_TYPES: InventoryType[] = ['ollama', 'images', 'workflows', 'tout'];

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number;
  vision: boolean;
  embedding: boolean;
}

export interface ImageModelInfo {
  id: string;
  name: string;
  sizeBytes: number;
  /** Modèle de l'Illustrateur (utilisé quand on ne choisit pas de workflow). */
  isDefault: boolean;
}

export interface ImageWorkflowInfo {
  /** Nom à donner à lancer_workflow. */
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
}

export interface ModelsInventory {
  ollama: { running: boolean; models: OllamaModelInfo[] };
  images: {
    /** ComfyUI installé (ou images simulées en test). */
    available: boolean;
    simulated: boolean;
    /** Modèles installés, le meilleur d'abord. */
    models: ImageModelInfo[];
    /** Modèles connus du hub mais pas installés (ids). */
    missing: string[];
  };
  /** Workflows d'images utilisables maintenant. */
  workflows: ImageWorkflowInfo[];
}

/** Paramètres de lancer_workflow, validés. */
export interface WorkflowRequest {
  workflow: string;
  prompt: string;
  width?: number;
  height?: number;
  seed?: number;
  count?: number;
  transparent?: boolean;
}

export const WORKFLOW_MIN_SIDE = 256;
export const WORKFLOW_MAX_SIDE = 2048;
export const WORKFLOW_SIDE_STEP = 16;
/** Au-delà, la génération sature la carte graphique : refusé avec un message clair. */
export const WORKFLOW_MAX_PIXELS = 1536 * 1536;
export const WORKFLOW_MAX_COUNT = 4;

/** Paramètres acceptés par lancer_workflow (tout autre nom est refusé : il serait sinon ignoré sans prévenir). */
export const WORKFLOW_PARAMS = ['workflow', 'prompt', 'modele', 'taille', 'graine', 'nombre', 'fond_transparent'] as const;

/** Phrase décrivant les paramètres d'un workflow d'images (identique pour tous les préréglages). */
export const WORKFLOW_PARAMS_TEXT =
  `prompt (description EN ANGLAIS, obligatoire) ; taille (« LARGEURxHAUTEUR », multiples de ${WORKFLOW_SIDE_STEP}, ${WORKFLOW_MIN_SIDE}-${WORKFLOW_MAX_SIDE} px, défaut ${DEFAULT_IMAGE_SIZE}x${DEFAULT_IMAGE_SIZE}) ; ` +
  `graine (entier, pour refaire la même image) ; nombre (1-${WORKFLOW_MAX_COUNT} images, défaut 1) ; fond_transparent (true = image aussi détourée)`;

export function parseInventoryType(raw: unknown): { type: InventoryType } | { error: string } {
  if (raw === undefined || raw === null || raw === '') return { type: 'tout' };
  const v = String(raw).trim().toLowerCase();
  const type = INVENTORY_TYPES.find((t) => t === v);
  return type ? { type } : { error: `Type inconnu : « ${String(raw).slice(0, 40)} ». Valeurs possibles : ${INVENTORY_TYPES.join(', ')}.` };
}

const gb = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1).replace('.', ',')} Go` : `${Math.max(1, Math.round(bytes / 1e6))} Mo`);

function ollamaSection(o: ModelsInventory['ollama']): string[] {
  if (!o.running) return ['Modèles Ollama : Ollama ne répond pas (non démarré ou non installé).'];
  if (!o.models.length) return ['Modèles Ollama : aucun modèle installé.'];
  return [
    `Modèles Ollama (${o.models.length}) :`,
    ...o.models.map((m) => `- ${m.name} — ${gb(m.sizeBytes)}${m.vision ? ', vision (lit les images)' : ''}${m.embedding ? ', embeddings (recherche par le sens, pas de discussion)' : ''}`),
  ];
}

function imagesSection(im: ModelsInventory['images']): string[] {
  if (!im.available || !im.models.length) return ["Modèles d'images (ComfyUI) : aucun installé (Réglages › Images locales)."];
  return [
    `Modèles d'images (ComfyUI${im.simulated ? ', SIMULÉS' : ''}) :`,
    ...im.models.map((m) => `- ${m.id} — ${m.name}, ${gb(m.sizeBytes)}${m.isDefault ? ' (par défaut de l’Illustrateur)' : ''}`),
    ...(im.missing.length ? [`  Connus mais non installés : ${im.missing.join(', ')}.`] : []),
  ];
}

function workflowsSection(workflows: ImageWorkflowInfo[]): string[] {
  if (!workflows.length) return ["Workflows d'images : aucun utilisable (ComfyUI non installé)."];
  return [
    `Workflows d'images (${workflows.length}) — à lancer avec lancer_workflow(workflow, prompt, …) :`,
    ...workflows.map((w) => `- ${w.id} — ${w.name}${w.isDefault ? ' (celui de l’Illustrateur par défaut)' : ''} : ${w.description}`),
    `  Paramètres : ${WORKFLOW_PARAMS_TEXT}.`,
  ];
}

/** Texte court et lisible renvoyé à Claude par lister_modeles. */
export function formatInventory(inv: ModelsInventory, type: InventoryType): string {
  const blocks: string[][] = [];
  if (type === 'ollama' || type === 'tout') blocks.push(ollamaSection(inv.ollama));
  if (type === 'images' || type === 'tout') blocks.push(imagesSection(inv.images));
  if (type === 'workflows' || type === 'tout') blocks.push(workflowsSection(inv.workflows));
  return blocks.map((b) => b.join('\n')).join('\n\n');
}

/** Workflow cité par son id ou son nom (sans tenir compte de la casse ni des espaces). */
export function resolveWorkflow(ref: string, workflows: ImageWorkflowInfo[]): ImageWorkflowInfo | undefined {
  const r = ref.trim().toLowerCase();
  return workflows.find((w) => w.id.toLowerCase() === r || w.name.toLowerCase() === r);
}

/** « 1024x768 », « 1024×768 » ou « 1024 » (carré) → largeur et hauteur, sinon une erreur lisible. */
export function parseSize(raw: unknown): { width: number; height: number } | { error: string } {
  const m = /^\s*(\d{2,5})\s*(?:[x×*]\s*(\d{2,5}))?\s*$/i.exec(String(raw));
  if (!m) return { error: `Taille invalide : « ${String(raw).slice(0, 40)} » (attendu : « 1024x1024 », ou un seul nombre pour une image carrée).` };
  const width = Number(m[1]);
  const height = m[2] ? Number(m[2]) : width;
  for (const [label, v] of [['largeur', width], ['hauteur', height]] as const) {
    if (v < WORKFLOW_MIN_SIDE || v > WORKFLOW_MAX_SIDE) return { error: `Taille refusée : ${label} ${v} px hors de ${WORKFLOW_MIN_SIDE}-${WORKFLOW_MAX_SIDE}.` };
    if (v % WORKFLOW_SIDE_STEP) return { error: `Taille refusée : ${label} ${v} px doit être un multiple de ${WORKFLOW_SIDE_STEP}.` };
  }
  if (width * height > WORKFLOW_MAX_PIXELS) return { error: `Taille refusée : ${width}x${height} est trop grande (au plus ${Math.round(Math.sqrt(WORKFLOW_MAX_PIXELS))}x${Math.round(Math.sqrt(WORKFLOW_MAX_PIXELS))} pixels au total).` };
  return { width, height };
}

/**
 * Valide les paramètres bruts de lancer_workflow (clients peu stricts : nombres et booléens parfois envoyés en texte).
 * `workflows` = ceux qui sont utilisables ; une erreur nomme toujours ce qui est possible.
 */
export function parseWorkflowArgs(args: any, workflows: ImageWorkflowInfo[]): { request: WorkflowRequest; workflow: ImageWorkflowInfo } | { error: string } {
  const given = args && typeof args === 'object' ? Object.keys(args) : [];
  const unknown = given.filter((k) => !(WORKFLOW_PARAMS as readonly string[]).includes(k));
  if (unknown.length) return { error: `Paramètre(s) non pris en charge : ${unknown.map((k) => `« ${k.slice(0, 40)} »`).join(', ')}. Acceptés : ${WORKFLOW_PARAMS.join(', ')}.` };

  const ref = String(args?.workflow ?? '').trim();
  const prompt = String(args?.prompt ?? '').trim();
  if (!ref) return { error: 'Paramètre manquant : « workflow » est obligatoire (voir lister_modeles type=workflows).' };
  if (!workflows.length) return { error: "Aucun workflow d'images utilisable : ComfyUI n'est pas installé (Réglages › Images locales)." };
  const workflow = resolveWorkflow(ref, workflows);
  if (!workflow) return { error: `Workflow inconnu : « ${ref.slice(0, 60)} ». Workflows disponibles : ${workflows.map((w) => w.id).join(', ')}.` };
  if (!prompt) return { error: 'Prompt vide : « prompt » est obligatoire (description de l’image, en anglais).' };

  const request: WorkflowRequest = { workflow: workflow.id, prompt };

  // Le modèle fait partie du workflow : on accepte seulement celui du workflow (aucun changement silencieux).
  const modele = args?.modele;
  if (modele !== undefined && modele !== null && String(modele).trim() !== '' && String(modele).trim().toLowerCase() !== workflow.id.toLowerCase()) {
    return {
      error: `Paramètre « modele » non pris en charge pour le workflow « ${workflow.id} » : le modèle fait partie du workflow (« ${workflow.id} » utilise son propre modèle). Pour un autre modèle, lance un autre workflow : ${workflows.map((w) => w.id).join(', ')}.`,
    };
  }

  if (args?.taille !== undefined && args.taille !== null && String(args.taille).trim() !== '') {
    const size = parseSize(args.taille);
    if ('error' in size) return size;
    request.width = size.width;
    request.height = size.height;
  }
  if (args?.graine !== undefined && args.graine !== null && String(args.graine).trim() !== '') {
    const seed = Number(args.graine);
    if (!Number.isSafeInteger(seed) || seed < 0) return { error: `Graine invalide : « ${String(args.graine).slice(0, 40)} » (entier positif ou nul attendu).` };
    request.seed = seed;
  }
  if (args?.nombre !== undefined && args.nombre !== null && String(args.nombre).trim() !== '') {
    const count = Number(args.nombre);
    if (!Number.isInteger(count) || count < 1 || count > WORKFLOW_MAX_COUNT) return { error: `Nombre d'images invalide : « ${String(args.nombre).slice(0, 40)} » (entre 1 et ${WORKFLOW_MAX_COUNT}).` };
    request.count = count;
  }
  const ft = args?.fond_transparent;
  if (ft === true || ft === 'true') request.transparent = true;
  else if (ft === false || ft === 'false') request.transparent = false;
  else if (ft !== undefined && ft !== null && ft !== '') return { error: `fond_transparent invalide : « ${String(ft).slice(0, 20)} » (true ou false).` };
  return { request, workflow };
}
