/**
 * Messages et questions dans l'interface : le hub n'ouvre jamais de boîte de dialogue du système
 * (`alert`, `confirm`, `prompt` bloqueraient la fenêtre et s'afficheraient par-dessus le reste).
 *
 * - `toast()` : petit message qui disparaît seul, se ferme d'un clic ; rouge pour une erreur.
 * - `confirmDialog()` : vraie question (Oui/Non). Échap annule, Entrée valide.
 * - `promptDialog()` : une question avec un champ de texte.
 */

export type ToastKind = 'info' | 'ok' | 'error';

const MAX_TOASTS = 4;

function stack(): HTMLElement {
  let box = document.getElementById('toast-stack');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toast-stack';
    // Zone « polie » : les lecteurs d'écran annoncent chaque nouveau message sans couper la parole.
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    box.setAttribute('aria-relevant', 'additions');
    document.body.appendChild(box);
  }
  return box;
}

/** Durée d'affichage : plus longue pour une erreur ou un long message (lisible sans se presser). */
function toastDuration(message: string, kind: ToastKind): number {
  const base = kind === 'error' ? 8000 : 4500;
  return Math.min(20000, base + Math.max(0, message.length - 60) * 40);
}

/** Message non bloquant. Un clic le ferme ; il disparaît seul ; passer la souris dessus le garde affiché. */
export function toast(message: string, kind: ToastKind = 'info'): void {
  // Erreur venue du processus principal : on retire le préfixe technique d'Electron.
  const text = String(message ?? '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim();
  if (!text) return;
  const box = stack();
  const item = document.createElement('div');
  item.className = `toast toast-${kind}`;
  if (kind === 'error') item.setAttribute('role', 'alert'); // les erreurs sont annoncées tout de suite
  item.title = 'Cliquer pour fermer';
  const msg = document.createElement('span');
  msg.className = 'toast-text';
  msg.textContent = text;
  item.appendChild(msg);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    item.classList.add('leaving');
    setTimeout(() => item.remove(), 200);
  };
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(close, toastDuration(text, kind));
  };
  item.addEventListener('click', close);
  item.addEventListener('mouseenter', () => clearTimeout(timer));
  item.addEventListener('mouseleave', arm);
  box.appendChild(item);
  arm();
  // Trop de messages d'un coup : on retire les plus anciens.
  const alive = [...box.children].filter((c) => !c.classList.contains('leaving'));
  for (const old of alive.slice(0, Math.max(0, alive.length - MAX_TOASTS))) old.dispatchEvent(new Event('click'));
}

/** Raccourci pour une erreur (affichée en rouge). */
export function toastError(err: unknown): void {
  const text = String((err as { message?: string } | null)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  toast(text, 'error');
}

// ---------- Fenêtres de question ----------

export interface ConfirmOptions {
  /** Libellé du bouton de validation (« OK » par défaut). */
  okLabel?: string;
  cancelLabel?: string;
  /** Action destructrice : bouton de validation en rouge, et le bouton « Annuler » est celui qui a le focus. */
  danger?: boolean;
}

interface Pending {
  close: (result: unknown) => void;
}
const openStack: Pending[] = [];
let keyHooked = false;

function hookKeys(): void {
  if (keyHooked) return;
  keyHooked = true;
  // En capture : tant qu'une fenêtre est ouverte, Échap / Entrée / Tab ne vont qu'à elle.
  document.addEventListener(
    'keydown',
    (e) => {
      const top = openStack[openStack.length - 1] as (Pending & { onKey?: (e: KeyboardEvent) => void }) | undefined;
      if (!top?.onKey) return;
      top.onKey(e);
    },
    true,
  );
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

let dlgSeq = 0;

function openDialog<T>(build: (api: { finish: (value: T) => void; body: HTMLElement; actions: HTMLElement }) => { focus: HTMLElement; submit: () => T; cancel: T; enterOnInput?: boolean }): Promise<T> {
  hookKeys();
  return new Promise<T>((resolve) => {
    const previous = document.activeElement as HTMLElement | null;
    const id = `dlg-${++dlgSeq}`;
    const overlay = el('div', 'dlg');
    const panel = el('div', 'dlg-panel');
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', `${id}-t`);
    const body = el('div', 'dlg-body');
    const actions = el('div', 'dlg-actions');
    panel.append(body, actions);
    overlay.appendChild(panel);
    let done = false;
    const entry: Pending & { onKey?: (e: KeyboardEvent) => void } = { close: () => {} };
    const finish = (value: T): void => {
      if (done) return;
      done = true;
      const i = openStack.indexOf(entry);
      if (i >= 0) openStack.splice(i, 1);
      overlay.remove();
      if (previous && document.contains(previous)) previous.focus();
      resolve(value);
    };
    entry.close = (r) => finish(r as T);
    const spec = build({ finish, body, actions });
    entry.onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(spec.cancel);
      } else if (e.key === 'Enter') {
        const t = e.target as HTMLElement;
        // Sur un bouton, Entrée l'actionne (c'est son rôle) ; ailleurs, elle valide.
        if (t && t.tagName === 'BUTTON') return;
        e.preventDefault();
        e.stopPropagation();
        finish(spec.submit());
      } else if (e.key === 'Tab') {
        // Le focus reste dans la fenêtre.
        const f = [...panel.querySelectorAll<HTMLElement>('button, input')].filter((x) => !(x as HTMLButtonElement).disabled);
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        const active = document.activeElement;
        if (!panel.contains(active)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    openStack.push(entry);
    // Un clic en dehors de la fenêtre = annuler.
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) finish(spec.cancel);
    });
    document.body.appendChild(overlay);
    spec.focus.focus();
  });
}

/** Découpe « Titre\nDétails » : la première ligne est la question, le reste est du texte plus discret. */
function fillMessage(body: HTMLElement, id: string, message: string): void {
  const [first, ...rest] = String(message).split('\n');
  const q = el('div', 'dlg-title', first);
  q.id = `${id}-t`;
  body.appendChild(q);
  const detail = rest.join('\n').trim();
  if (detail) body.appendChild(el('div', 'dlg-detail', detail));
}

/**
 * Pose une question. Résout `true` (bouton de validation, Entrée) ou `false` (Annuler, Échap, clic à côté).
 * La première ligne du message est la question ; les lignes suivantes, le détail.
 */
export function confirmDialog(message: string, opts: ConfirmOptions = {}): Promise<boolean> {
  return openDialog<boolean>(({ finish, body, actions }) => {
    fillMessage(body, `dlg-${dlgSeq}`, message);
    const cancel = el('button', 'btn ghost dlg-cancel', opts.cancelLabel ?? 'Annuler');
    cancel.type = 'button';
    const ok = el('button', `btn ${opts.danger ? 'danger' : 'primary'} dlg-ok`, opts.okLabel ?? 'OK');
    ok.type = 'button';
    cancel.addEventListener('click', () => finish(false));
    ok.addEventListener('click', () => finish(true));
    actions.append(cancel, ok);
    // Action destructrice : le focus est sur « Annuler » pour qu'un Entrée distrait ne supprime rien.
    return { focus: opts.danger ? cancel : ok, submit: () => !opts.danger, cancel: false };
  });
}

/** Question avec un champ de texte. Résout le texte saisi, ou `null` si on annule. */
export function promptDialog(message: string, value = '', opts: ConfirmOptions = {}): Promise<string | null> {
  return openDialog<string | null>(({ finish, body, actions }) => {
    fillMessage(body, `dlg-${dlgSeq}`, message);
    const input = el('input', 'dlg-input');
    input.type = 'text';
    input.value = value;
    input.spellcheck = false;
    body.appendChild(input);
    const cancel = el('button', 'btn ghost dlg-cancel', opts.cancelLabel ?? 'Annuler');
    cancel.type = 'button';
    const ok = el('button', 'btn primary dlg-ok', opts.okLabel ?? 'OK');
    ok.type = 'button';
    cancel.addEventListener('click', () => finish(null));
    ok.addEventListener('click', () => finish(input.value));
    actions.append(cancel, ok);
    queueMicrotask(() => input.select());
    return { focus: input, submit: () => input.value, cancel: null };
  });
}
