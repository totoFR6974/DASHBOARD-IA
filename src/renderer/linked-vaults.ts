// Coffres liés, côté interface (« Ajouter un coffre existant ») :
// - bouton « Ajouter un coffre existant… » (onglet Connaissances et Réglages › Base de connaissances) : choix du dossier,
//   fenêtre de confirmation (nom modifiable, coffre Obsidian détecté, nombre de notes, refus clairs) ;
// - badges « coffre lié », « lecture seule », « introuvable » et bandeau de l'onglet Connaissances ;
// - Réglages : liste des coffres liés (renommer, autoriser l'écriture, localiser, retirer).
// Le dossier d'un coffre lié reste à sa place : retirer un coffre ne supprime jamais ses fichiers (c'est écrit dans la confirmation).
import type { HubApi, KnowledgeBaseInfo, KnowledgeInfo, LinkedVaultCheck } from '../shared/types';
import { confirmDialog, promptDialog } from './dialogs';

export interface LinkedVaultsDeps {
  hub: HubApi;
  toast: (msg: string, kind?: 'info' | 'ok' | 'error') => void;
  /** Le hub a changé de coffres liés : recharge les listes ; `selectId` = base à afficher ensuite dans Connaissances. */
  changed: (selectId?: string) => void | Promise<void>;
  /** Affiche le coffre dans l'onglet Connaissances. */
  open: (id: string) => void;
  /** Retombe sur une autre base si le coffre affiché est retiré. */
  baseGone: (id: string) => void;
}

let deps: LinkedVaultsDeps | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') (e as any)[k] = v;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

const cleanErr = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

const CSS = `
.lv-badge { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); white-space: nowrap; flex-shrink: 0; }
.lv-badge.ro { background: rgba(255,255,255,.07); color: var(--muted); }
.lv-badge.miss { background: rgba(242,92,92,.14); color: var(--err); }
.lv-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 18px; border-bottom: 1px solid var(--line); font-size: 13px; background: rgba(255,255,255,.025); }
.lv-banner.miss { background: rgba(242,92,92,.08); }
.lv-banner .grow { flex: 1 1 260px; min-width: 0; }
.lv-banner .btn { white-space: nowrap; }
.kn-head { flex-wrap: wrap; }
.lv-list { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.lv-title { font-weight: 600; }
.lv-item { border: 1px solid var(--line-strong); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; background: rgba(255,255,255,.025); }
.lv-item .top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.lv-item .top .name { font-weight: 600; }
.lv-item code { word-break: break-all; font-size: 12px; }
.lv-item .row { justify-content: flex-start; gap: 6px; flex-wrap: wrap; }
.lv-item .err { color: var(--err); font-size: 13px; }
.lv-modal-back { position: fixed; inset: 0; z-index: 90; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; padding: 16px; }
.lv-modal { width: min(520px, 100%); max-height: 90vh; overflow: auto; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--base); box-shadow: var(--shadow); padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; }
.lv-modal h3 { margin: 0; font-size: 16px; }
.lv-modal code { word-break: break-all; font-size: 12px; }
.lv-modal input[type=text] { width: 100%; }
.lv-modal .err { color: var(--err); font-size: 13px; }
.lv-modal .ok { color: var(--ok); font-size: 13px; }
.lv-modal .row { justify-content: flex-end; gap: 8px; }
`;

export function initLinkedVaults(d: LinkedVaultsDeps): void {
  deps = d;
  if (!document.getElementById('linked-vaults-css')) document.head.append(el('style', { id: 'linked-vaults-css' }, CSS));
}

// ---------- Badges et libellés ----------

/** Libellé d'une base dans un sélecteur : « Nom · coffre lié, lecture seule (12) ». */
export function baseOptionLabel(b: Pick<KnowledgeBaseInfo, 'name' | 'folderPath' | 'noteCount' | 'linked' | 'readOnly' | 'missing'>): string {
  if (!b.linked) return `${b.name}${b.folderPath ? ' · dossier' : ''} (${b.noteCount})`;
  const tags = ['coffre lié', b.readOnly ? 'lecture seule' : '', b.missing ? 'introuvable' : ''].filter(Boolean).join(', ');
  return `${b.name} · ${tags} (${b.noteCount})`;
}

/** Badges « coffre lié » + « lecture seule » (+ « introuvable »), ou rien pour une base ordinaire. */
export function linkedBadges(b: { linked?: boolean; readOnly?: boolean; missing?: boolean } | null | undefined): HTMLElement[] {
  if (!b?.linked) return [];
  const out = [el('span', { class: 'lv-badge', title: 'Dossier existant ailleurs sur le PC, branché comme base sans être copié ni déplacé' }, 'coffre lié')];
  if (b.readOnly) out.push(el('span', { class: 'lv-badge ro', title: 'Le hub n’écrit rien dans ce coffre' }, 'lecture seule'));
  if (b.missing) out.push(el('span', { class: 'lv-badge miss', title: 'Le dossier n’existe plus à cet emplacement' }, 'introuvable'));
  return out;
}

/** Indication sous le sélecteur de base d'une discussion : où va sa note quand la base liée est en lecture seule. */
export function convBaseHint(base: KnowledgeBaseInfo | undefined, noteBase: KnowledgeBaseInfo | undefined): HTMLElement | null {
  if (!base?.linked || !(base.readOnly || base.missing)) return null;
  const where = noteBase && noteBase.id !== base.id ? `« ${noteBase.name} »` : 'la base du dossier de travail (ou la base Hub)';
  return el(
    'span',
    { class: 'lv-badge ro', title: `Coffre en lecture seule : l’IA le consulte, mais la note de cette discussion est écrite dans ${where}.` },
    `lecture seule · note dans ${noteBase && noteBase.id !== base.id ? noteBase.name : 'une autre base'}`,
  );
}

// ---------- Ajout ----------

let adding = false;

/** « Ajouter un coffre existant… » : sélecteur de dossier, vérification, confirmation, enregistrement. */
export async function addLinkedVaultFlow(): Promise<void> {
  const d = deps;
  if (!d || adding) return;
  adding = true;
  try {
    for (;;) {
      const path = await d.hub.pickLinkedVault().catch(() => null);
      if (!path) return;
      let check: LinkedVaultCheck;
      try {
        check = await d.hub.checkLinkedVault(path);
      } catch (err) {
        d.toast(cleanErr(err), 'error');
        return;
      }
      const res = await confirmModal(check, async (name) => {
        const info = await d.hub.addLinkedVault(check.path, name);
        await d.changed(info.id);
      });
      if (res === 'again') continue;
      return;
    }
  } finally {
    adding = false;
  }
}

/**
 * Fenêtre de confirmation. 'again' = choisir un autre dossier ; 'done' = ajouté ou abandonné. `add` enregistre le coffre :
 * en cas d'erreur (nom déjà pris…), elle est affichée dans la fenêtre, qui reste ouverte.
 */
function confirmModal(check: LinkedVaultCheck, add: (name: string) => Promise<void>): Promise<'again' | 'done'> {
  return new Promise((resolve) => {
    const back = el('div', { class: 'lv-modal-back', id: 'lv-modal' });
    const done = (v: 'again' | 'done') => {
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        done('done');
      }
    };
    document.addEventListener('keydown', onKey, true);
    back.addEventListener('mousedown', (e) => {
      if (e.target === back) done('done');
    });
    const box = el('div', { class: 'lv-modal', role: 'dialog', 'aria-label': 'Ajouter un coffre existant' }, el('h3', {}, 'Ajouter un coffre existant'), el('code', { id: 'lv-path' }, check.path));
    if (check.problem) {
      box.append(
        el('p', { class: 'err', id: 'lv-problem' }, check.problem),
        el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn ghost', onclick: () => done('done') }, 'Fermer'), el('button', { type: 'button', class: 'btn primary', onclick: () => done('again') }, 'Choisir un autre dossier…')),
      );
    } else {
      const name = el('input', { type: 'text', id: 'lv-name', value: check.suggestedName, maxLength: 60, 'aria-label': 'Nom du coffre' });
      const err = el('p', { class: 'err hidden', id: 'lv-name-err' });
      let busy = false;
      const submit = async () => {
        const n = name.value.trim();
        if (busy) return;
        if (!n) {
          err.textContent = 'Donne un nom au coffre.';
          err.classList.remove('hidden');
          return;
        }
        busy = true;
        try {
          await add(n);
          done('done');
        } catch (e) {
          err.textContent = cleanErr(e);
          err.classList.remove('hidden');
          busy = false;
        }
      };
      name.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void submit();
      });
      box.append(
        el('p', { class: check.obsidian ? 'ok' : 'muted small', id: 'lv-kind' }, check.obsidian ? 'Coffre Obsidian détecté (dossier .obsidian) : son nom est proposé ci-dessous.' : 'Dossier de notes Markdown (pas de dossier .obsidian).'),
        el('p', { class: 'small', id: 'lv-count' }, `${plural(check.noteCount, 'note')} à indexer (fichiers .md ; dossiers cachés, .obsidian, .git et fichiers de plus de 2 Mo ignorés).`),
        el('label', {}, 'Nom du coffre dans le hub', name),
        err,
        el(
          'p',
          { class: 'muted small' },
          'Le dossier reste à sa place : rien n’est copié ni déplacé. Il est ajouté en lecture seule : le hub n’y écrit rien (aucun fichier créé), l’IA peut seulement le consulter. Tu pourras autoriser l’écriture plus tard dans Réglages › Base de connaissances.',
        ),
        el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn ghost', id: 'lv-cancel', onclick: () => done('done') }, 'Annuler'), el('button', { type: 'button', class: 'btn primary', id: 'lv-confirm', onclick: () => void submit() }, 'Ajouter le coffre')),
      );
      setTimeout(() => {
        name.focus();
        name.select();
      }, 0);
    }
    back.append(box);
    document.body.append(back);
  });
}

// ---------- Onglet Connaissances : bandeau ----------

/** Bandeau sous l'en-tête pour un coffre lié (lecture seule, ou introuvable avec Localiser / Retirer). */
export function linkedBanner(info: KnowledgeInfo | null, base: KnowledgeBaseInfo | undefined): HTMLElement | null {
  if (!info?.linked || !base) return null;
  if (info.missing) {
    return el(
      'div',
      { class: 'lv-banner miss', id: 'lv-banner' },
      el('span', { class: 'grow' }, `Le dossier du coffre « ${base.name} » est introuvable (${base.dir}). Disque débranché ou dossier déplacé ? Les notes reviennent dès qu’il est de nouveau là.`),
      el('button', { type: 'button', class: 'btn small', id: 'lv-banner-locate', onclick: () => void locate(base) }, 'Localiser…'),
      el('button', { type: 'button', class: 'btn small danger', id: 'lv-banner-remove', onclick: () => void removeVault(base) }, 'Retirer'),
    );
  }
  return el(
    'div',
    { class: 'lv-banner', id: 'lv-banner' },
    el(
      'span',
      { class: 'grow' },
      info.readOnly
        ? `Coffre lié en lecture seule : les notes ne sont pas modifiables ici, et le hub n’écrit rien dans ce dossier. La note d’une discussion liée est écrite dans une autre base.`
        : `Coffre lié : le hub peut y écrire (notes, notes de discussion). Réglages › Base de connaissances pour repasser en lecture seule.`,
    ),
  );
}

// ---------- Actions ----------

async function locate(b: KnowledgeBaseInfo): Promise<void> {
  const d = deps!;
  const path = await d.hub.pickLinkedVault().catch(() => null);
  if (!path) return;
  try {
    await d.hub.relocateLinkedVault(b.id, path);
    await d.changed(b.id);
  } catch (err) {
    d.toast(cleanErr(err), 'error');
  }
}

async function removeVault(b: KnowledgeBaseInfo): Promise<void> {
  const d = deps!;
  const ok = await confirmDialog(
    `Retirer le coffre « ${b.name} » du hub ?\n\n` +
      `Le hub l’oublie : son réglage et son index de recherche par le sens sont supprimés, et les discussions qui l’utilisaient reprennent la base par défaut.\n\n` +
      `Tes fichiers ne sont JAMAIS touchés : le dossier (${b.dir}) et toutes ses notes restent exactement où ils sont.`,
    { okLabel: 'Retirer' },
  );
  if (!ok) return;
  try {
    await d.hub.removeLinkedVault(b.id);
    d.baseGone(b.id);
    await d.changed();
  } catch (err) {
    d.toast(cleanErr(err), 'error');
  }
}

async function setWritable(b: KnowledgeBaseInfo, writable: boolean): Promise<boolean> {
  const d = deps!;
  if (writable) {
    const ok = await confirmDialog(
      `Autoriser le hub à écrire dans « ${b.name} » ?\n\n` +
        `Le hub pourra créer, modifier et mettre à la corbeille (.corbeille) des notes dans ce dossier, y écrire la note de chaque discussion liée.\n\nAucun autre fichier n’est ajouté (ni identité de base, ni note d’accueil).\n\n` +
        `Ce sont tes vraies notes : fais une sauvegarde du dossier avant si elles comptent. Tu peux repasser en lecture seule à tout moment.`,
      { okLabel: 'Autoriser l’écriture' },
    );
    if (!ok) return false;
  }
  try {
    await d.hub.setLinkedVaultWritable(b.id, writable);
    await d.changed();
    return true;
  } catch (err) {
    d.toast(cleanErr(err), 'error');
    return false;
  }
}

async function rename(b: KnowledgeBaseInfo): Promise<void> {
  const d = deps!;
  const next = await promptDialog('Nouveau nom du coffre dans le hub :', b.name, { okLabel: 'Renommer' });
  if (next === null || !next.trim() || next.trim() === b.name) return;
  try {
    await d.hub.renameLinkedVault(b.id, next);
    await d.changed();
  } catch (err) {
    d.toast(cleanErr(err), 'error');
  }
}

// ---------- Réglages ----------

/** Réglages › Base de connaissances : « Coffres existants » (liste + bouton d'ajout). */
export async function renderLinkedSettings(): Promise<void> {
  const d = deps;
  const box = document.getElementById('kn-linked-body');
  if (!d || !box) return;
  const bases = (await d.hub.listKnowledgeBases().catch(() => [] as KnowledgeBaseInfo[])).filter((b) => b.linked);
  const items = bases.map((b) => {
    const writable = !b.readOnly;
    const check = el('input', { type: 'checkbox', class: 'lv-writable', checked: writable, disabled: !!b.missing });
    check.addEventListener('change', async () => {
      const want = check.checked;
      const ok = await setWritable(b, want);
      if (!ok) check.checked = !want;
    });
    return el(
      'div',
      { class: 'lv-item', 'data-id': b.id },
      el('div', { class: 'top' }, el('span', { class: 'name' }, b.name), ...linkedBadges(b), b.obsidian ? el('span', { class: 'lv-badge ro' }, 'Obsidian') : null, el('span', { class: 'muted small' }, b.missing ? '' : plural(b.noteCount, 'note'))),
      el('code', { title: b.dir }, b.dir),
      b.missing ? el('div', { class: 'err' }, 'Dossier introuvable : disque débranché ou dossier déplacé. Localise-le, ou retire le coffre.') : null,
      el('label', { class: 'check', title: 'Décoché (recommandé) : le hub ne modifie rien dans ce coffre. Coché : comportement d’une base ordinaire (création de notes, note de chaque discussion).' }, check, ' Autoriser le hub à écrire dans ce coffre'),
      el(
        'div',
        { class: 'row' },
        el('button', { type: 'button', class: 'btn small', onclick: () => d.open(b.id) }, 'Ouvrir dans Connaissances'),
        el('button', { type: 'button', class: 'btn small', onclick: () => void rename(b) }, 'Renommer'),
        el('button', { type: 'button', class: 'btn small', onclick: () => void locate(b) }, 'Localiser…'),
        el('button', { type: 'button', class: 'btn small danger', onclick: () => void removeVault(b) }, 'Retirer'),
      ),
    );
  });
  box.replaceChildren(
    el(
      'div',
      { class: 'lv-list' },
      el('div', { class: 'lv-title' }, 'Coffres existants'),
      el('p', { class: 'muted small' }, 'Branche un dossier de notes ou un coffre Obsidian déjà présent sur ce PC. Il reste à sa place (rien n’est copié ni déplacé) et il est en lecture seule par défaut. Propre à cet appareil : il n’est pas synchronisé.'),
      ...items,
      el('div', { class: 'row', style: 'justify-content:flex-start' }, el('button', { type: 'button', class: 'btn small', id: 'lv-add-settings', onclick: () => void addLinkedVaultFlow() }, 'Ajouter un coffre existant…')),
    ),
  );
}

/** Bouton d'ajout de l'onglet Connaissances. */
export function addLinkedButton(): HTMLElement {
  return el('button', { type: 'button', class: 'btn small', id: 'kn-add-linked', title: 'Brancher un dossier de notes ou un coffre Obsidian existant, sans le copier ni le déplacer', onclick: () => void addLinkedVaultFlow() }, 'Ajouter un coffre existant…');
}
