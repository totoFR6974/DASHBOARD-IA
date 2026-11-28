// Coffres liés (« Ajouter un coffre existant ») : un dossier de notes Markdown ou un coffre Obsidian déjà présent ailleurs
// sur le PC, branché comme base de connaissances SANS rien copier ni déplacer. Ce module ne fait que VÉRIFIER un dossier
// (refus propres) et choisir un nom ; il n'écrit jamais rien. L'enregistrement est dans les réglages du hub (par appareil).
// Sans Electron : testable avec selftest / test:vaults.
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type { LinkedVault, LinkedVaultCheck } from '../shared/types';
import { Knowledge, safeFileName } from './knowledge';

/** Ce que le dossier ne doit ni être, ni contenir, ni se trouver dedans. */
export interface LinkedVaultContext {
  /** Dossier de données du hub (réglages, index, discussions) et dossier de l'appli. */
  dataDir: string;
  /** Base « Hub » + racine des autres bases + chaque base du hub. */
  hubDirs: string[];
  /** Dossier personnel de l'utilisateur (refusé en entier). */
  home: string;
  /** Coffres déjà liés. */
  linked: LinkedVault[];
  /** Noms déjà pris par les bases du hub (insensible à la casse). */
  takenNames: string[];
}

const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
const inside = (child: string, parent: string) => (resolve(child).toLowerCase() + sep).startsWith(resolve(parent).toLowerCase().replace(/[\\/]+$/, '') + sep) && !same(child, parent);

/** Chemin réel (liens symboliques et jonctions résolus) ; le chemin tel quel s'il n'existe pas. */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Les deux formes (saisie et chemin réel) : un lien vers le dossier de données ne doit pas passer. */
function forms(p: string): string[] {
  const a = resolve(p);
  const b = real(p);
  return a.toLowerCase() === b.toLowerCase() ? [a] : [a, b];
}

/** Nom unique parmi `taken` (insensible à la casse) : « Nom », « Nom (2) »… */
export function uniqueName(wanted: string, taken: string[]): string {
  const base = safeFileName(wanted, 60);
  const set = new Set(taken.map((t) => t.trim().toLowerCase()));
  let name = base;
  for (let n = 2; set.has(name.toLowerCase()); n++) name = `${base} (${n})`;
  return name;
}

/** Noms interdits à l'affichage : vides, trop longs, caractères de contrôle. */
export function cleanLinkedName(raw: string): string {
  const name = String(raw ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('Donne un nom au coffre.');
  if (name.length > 60) throw new Error('Nom trop long (60 caractères au plus).');
  return name;
}

/**
 * Inspecte un dossier avant de le lier. Ne modifie rien. `problem` explique le refus ; absent = ajout possible.
 * `ignoreId` : coffre en cours de « Localiser » (il peut retrouver son propre dossier).
 */
export function checkLinkedFolder(rawPath: string, ctx: LinkedVaultContext, ignoreId?: string): LinkedVaultCheck {
  const raw = String(rawPath ?? '').trim();
  const out: LinkedVaultCheck = { path: raw, suggestedName: '', obsidian: false, noteCount: 0 };
  if (!raw || raw.includes('\0') || !isAbsolute(raw)) return { ...out, problem: 'Choisis un dossier (chemin complet).' };
  const dir = resolve(raw);
  out.path = dir;
  out.suggestedName = uniqueName(basename(dir) || 'Coffre', [...ctx.takenNames, ...ctx.linked.filter((v) => v.id !== ignoreId).map((v) => v.name)]);
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    /* absent */
  }
  if (!isDir) return { ...out, problem: 'Dossier introuvable (ou ce n’est pas un dossier).' };
  const r = real(dir);
  if (parse(dir).root.toLowerCase() === dir.toLowerCase() || parse(r).root.toLowerCase() === r.toLowerCase()) {
    return { ...out, problem: 'Choisis un sous-dossier : pas la racine d’un disque.' };
  }
  if (forms(ctx.home).some((h) => forms(dir).some((d) => same(d, h)))) {
    return { ...out, problem: 'Choisis un sous-dossier : pas ton dossier personnel en entier.' };
  }
  for (const v of ctx.linked) {
    if (v.id === ignoreId) continue;
    const vForms = forms(v.path);
    for (const d of forms(dir)) {
      if (vForms.some((x) => same(d, x))) return { ...out, problem: `Ce dossier est déjà ajouté (« ${v.name} »).` };
      if (vForms.some((x) => inside(d, x) || inside(x, d))) return { ...out, problem: `Ce dossier chevauche le coffre déjà ajouté « ${v.name} » : les mêmes notes seraient comptées deux fois.` };
    }
  }
  // Données internes du hub et bases du hub : ni identique, ni contenu, ni contenant.
  const hubSide = [{ p: ctx.dataDir, label: 'les données internes du hub' }, ...ctx.hubDirs.filter(Boolean).map((p) => ({ p, label: 'une base du hub' }))];
  for (const h of hubSide) {
    if (!h.p) continue;
    const hForms = forms(h.p);
    for (const d of forms(dir)) {
      for (const x of hForms) {
        if (same(d, x)) return { ...out, problem: `Ce dossier est ${h.label} : il est déjà géré par le hub.` };
        if (inside(d, x)) return { ...out, problem: `Ce dossier se trouve dans ${h.label} : il est déjà géré par le hub.` };
        if (inside(x, d)) return { ...out, problem: `Ce dossier contient ${h.label} : choisis-en un autre.` };
      }
    }
  }
  const obsidian = existsSync(join(dir, '.obsidian')) && safeIsDir(join(dir, '.obsidian'));
  // Même parcours que celui du hub (exclusions, 2 Mo, liens symboliques) : le nombre annoncé est celui qui sera indexé.
  const noteCount = new Knowledge(() => dir, () => undefined, () => true, { linked: true, readOnly: () => true }).info().noteCount;
  return { ...out, obsidian, noteCount };
}

function safeIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Identifiant stable d'un coffre lié : jamais le chemin (qui peut changer avec « Localiser »). */
export function newLinkedId(): string {
  return `lv-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}
