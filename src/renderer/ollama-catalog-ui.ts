// Réglages › Modules complémentaires › « Ajouter un modèle Ollama » : installer, mettre à jour, supprimer et affecter
// des modèles Ollama sans ouvrir Ollama ni un terminal.
//  - liste choisie (src/shared/ollama-catalog.ts), groupée, avec le badge « tient en VRAM » calculé sur CETTE machine ;
//  - champ libre « modele:tag » ou « hf.co/auteur/depot:quant » (validation immédiate, nom invalide refusé) ;
//  - recherche Hugging Face (dépôts GGUF → quantifications → installation) ;
//  - modèles installés : taille, mettre à jour, supprimer (confirmation en ligne), « Utiliser pour… » ;
//  - un seul téléchargement à la fois, avec progression et annulation.
// L'état vient du hub (src/main/ollama-models.ts) ; la progression arrive par l'événement 'ollamaPull'.
// Aucune fenêtre surgissante (confirmations en ligne) : tout reste dans la carte.
import type { AgentRole, HfModelHit, HfQuant, HubApi, InstalledOllamaModel, OllamaCatalogState, OllamaModelCheck, OllamaPullProgress } from '../shared/types';
import { fitFor, fmtGb, OLLAMA_CATALOG, OLLAMA_CATALOG_GROUPS, parseOllamaModelName, sameModel, type Fit } from '../shared/ollama-catalog';
import { icon } from './icons';
import { cleanErr, el, fmtSize } from './module-offer';

export interface OllamaCatalogDeps {
  hub: HubApi;
}

interface PendingInstall {
  name: string;
  update: boolean;
  check: OllamaModelCheck;
}

interface HfState {
  hits: HfModelHit[] | null;
  loading: boolean;
  error: string;
  repo: string;
  quants: { quant: HfQuant; check: OllamaModelCheck | null }[] | null;
  quantsLoading: boolean;
}

const st = {
  deps: null as OllamaCatalogDeps | null,
  box: null as HTMLElement | null,
  state: null as OllamaCatalogState | null,
  roles: [] as AgentRole[],
  loadError: '',
  pull: null as OllamaPullProgress | null,
  /** Dernier résultat d'un téléchargement (réussi ou non), gardé à l'écran jusqu'au prochain. */
  last: null as OllamaPullProgress | null,
  pending: null as PendingInstall | null,
  confirmDelete: '' as string,
  useFor: '' as string,
  busyName: '' as string,
  free: { text: '', check: null as OllamaModelCheck | null, error: '' },
  hf: { hits: null, loading: false, error: '', repo: '', quants: null, quantsLoading: false } as HfState,
  /** Modèle fraîchement installé : on propose tout de suite « Utiliser pour… ». */
  fresh: '' as string,
};

let loading: Promise<void> | null = null;
let freeTimer = 0;
let freeSeq = 0;

const hw = () => st.state?.hardware ?? { gpu: null, chip: null, ramGb: 0 };
const isInstalled = (name: string) => !!st.state?.installed.some((m) => sameModel(m.name, name));
const pulling = () => st.pull?.state === 'queued' || st.pull?.state === 'running';
const hub = () => st.deps!.hub;

// ---------- Chargement de l'état ----------

async function refresh(): Promise<void> {
  if (!st.deps) return;
  if (loading) return loading;
  loading = (async () => {
    try {
      const [state, roles] = await Promise.all([hub().ollamaModels(), hub().listRoles().then((r) => r.roles)]);
      st.state = state;
      st.roles = roles;
      st.loadError = '';
      if (state.pulling && !st.pull) st.pull = state.pulling;
    } catch (err) {
      st.loadError = cleanErr(err);
    } finally {
      loading = null;
      renderAll();
    }
  })();
  return loading;
}

export function initOllamaCatalog(deps: OllamaCatalogDeps): void {
  st.deps = deps;
  let timer = 0;
  const later = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), 400);
  };
  deps.hub.onEvent((ev) => {
    if (ev.type === 'ollamaPull') {
      onPull(ev.progress);
    } else if (ev.type === 'roles' || ev.type === 'providers') {
      // Un agent ou un modèle a changé ailleurs (assistant, menus) : la liste « installés » suit.
      if (st.box) later();
    }
  });
}

function onPull(p: OllamaPullProgress): void {
  if (p.state === 'queued' || p.state === 'running') {
    st.pull = p;
    st.last = null;
  } else {
    st.pull = null;
    st.last = p;
    if (p.state === 'done') {
      st.fresh = p.update ? '' : p.model;
      if (st.fresh) st.useFor = st.fresh;
    }
    void refresh();
  }
  renderPull();
  renderCatalog();
  renderInstalled();
  renderHf();
  renderFreeResult();
}

// ---------- Squelette ----------

/** Crée (une fois) le contenu de la carte dans `box`, puis recharge l'état. */
export function renderOllamaCatalog(box: HTMLElement): void {
  if (!st.deps) return;
  if (st.box !== box || !box.dataset.ready) {
    st.box = box;
    box.dataset.ready = '1';
    box.replaceChildren(buildSkeleton());
  }
  renderAll();
  void refresh();
}

function buildSkeleton(): Node {
  const freeInput = el('input', {
    id: 'oc-free-input',
    type: 'text',
    class: 'oc-input',
    placeholder: 'ex. qwen3:8b  ou  hf.co/auteur/depot:Q4_K_M',
    spellcheck: false,
    autocomplete: 'off',
    'aria-label': 'Nom du modèle à installer',
  });
  freeInput.addEventListener('input', onFreeInput);
  freeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void installFree();
    }
  });
  const hfInput = el('input', { id: 'oc-hf-input', type: 'text', class: 'oc-input', placeholder: 'ex. gemma, mistral, code…', spellcheck: false, autocomplete: 'off', 'aria-label': 'Chercher sur Hugging Face' });
  hfInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void searchHf();
    }
  });
  return el(
    'div',
    { class: 'oc' },
    el('div', { class: 'mod-top' }, el('span', { class: 'mod-ico' }, icon('download', 20)), el('b', { class: 'mod-name' }, 'Ajouter un modèle Ollama'), el('span', { class: 'mod-spacer' }), el('span', { id: 'oc-summary', class: 'muted small' })),
    el('p', { class: 'muted small oc-intro' }, 'Installe un modèle en un clic : il apparaît ensuite dans les menus de modèle et pour tes agents. Le modèle est téléchargé une fois, puis tout se passe sur ce PC.'),
    el('div', { id: 'oc-status' }),
    el('div', { id: 'oc-pull' }),
    el('div', { id: 'oc-confirm' }),
    el('div', { class: 'oc-section' }, el('div', { class: 'oc-title' }, 'Une liste choisie'), el('div', { id: 'oc-catalog', class: 'oc-catalog' })),
    el(
      'div',
      { class: 'oc-section', id: 'oc-free' },
      el('div', { class: 'oc-title' }, 'Un autre modèle'),
      el('p', { class: 'muted small' }, 'Écris son nom exact (nom:tag) ou celui d’un modèle Hugging Face (hf.co/auteur/depot:quantification).'),
      el(
        'div',
        { class: 'oc-row' },
        freeInput,
        el('button', { type: 'button', id: 'oc-free-install', class: 'btn small primary', onclick: () => void installFree() }, 'Installer'),
        el('button', { type: 'button', id: 'oc-library', class: 'btn ghost small', onclick: () => void hub().openExternal('https://ollama.com/library').catch((e) => say(cleanErr(e), false)) }, 'Parcourir ollama.com/library ↗'),
      ),
      el('div', { id: 'oc-free-result', class: 'oc-free-result' }),
    ),
    el(
      'div',
      { class: 'oc-section', id: 'oc-hf' },
      el('div', { class: 'oc-title' }, 'Chercher sur Hugging Face'),
      el('p', { class: 'muted small' }, 'Dépôts au format GGUF, les plus téléchargés d’abord. Rien n’est envoyé à Hugging Face à part ta recherche.'),
      el('div', { class: 'oc-row' }, hfInput, el('button', { type: 'button', id: 'oc-hf-search', class: 'btn small', onclick: () => void searchHf() }, 'Chercher')),
      el('div', { id: 'oc-hf-result' }),
    ),
    el('div', { class: 'oc-section', id: 'oc-installed-box' }, el('div', { class: 'oc-title' }, 'Modèles installés'), el('div', { id: 'oc-installed' })),
  );
}

function renderAll(): void {
  renderStatus();
  renderPull();
  renderConfirm();
  renderCatalog();
  renderFreeResult();
  renderHf();
  renderInstalled();
}

const $ = (id: string) => document.getElementById(id);

/**
 * Message affiché dans le bloc (jamais de boîte de dialogue : ni `alert`, ni `showMessageBox`) : succès en vert,
 * erreur en rouge, avec un bouton « OK » pour le fermer.
 */
function say(message: string, ok = true): void {
  st.last = { model: '', state: ok ? 'done' : 'error', message };
  renderPull();
}

// ---------- Badges ----------

function fitBadge(fit: Fit): HTMLElement {
  return el('span', { class: `tag oc-fit oc-fit-${fit.level}`, title: fit.detail }, fit.label);
}

// ---------- État général ----------

function renderStatus(): void {
  const box = $('oc-status');
  if (!box) return;
  const s = st.state;
  const sum = $('oc-summary');
  if (sum) {
    sum.textContent = s?.running
      ? `${s.installed.length} modèle${s.installed.length > 1 ? 's' : ''} · ${fmtSize(s.totalBytes)} sur le disque${s.freeDiskBytes !== undefined ? ` · ${fmtSize(s.freeDiskBytes)} libres` : ''}`
      : '';
  }
  const parts: Node[] = [];
  if (st.loadError) parts.push(el('div', { class: 'mod-note' }, icon('warn', 13), ` ${st.loadError}`));
  if (s && !s.running) {
    parts.push(
      el(
        'div',
        { class: 'mod-note oc-stopped' },
        icon('warn', 13),
        ' Ollama n’est pas démarré (ou pas installé) : lance-le, puis reviens ici. Tu peux aussi l’installer avec l’assistant d’installation. ',
        el('button', { type: 'button', class: 'btn ghost small', onclick: () => void refresh() }, '↻ Revérifier'),
      ),
    );
  }
  const g = s?.hardware;
  if (g) {
    const what = g.chip ? `${g.chip.name}, ${fmtGb(g.chip.memoryGb)} de mémoire partagée` : g.gpu ? `${g.gpu.name}, ${fmtGb(g.gpu.vramGb)} de mémoire vidéo` : `pas de carte graphique NVIDIA détectée (processeur seul), ${fmtGb(g.ramGb)} de mémoire`;
    parts.push(el('div', { class: 'muted small oc-hw' }, `Pour ce PC : ${what}. Les badges « tient en VRAM » en tiennent compte.`));
  }
  box.replaceChildren(...parts);
}

// ---------- Téléchargement en cours ----------

function renderPull(): void {
  const box = $('oc-pull');
  if (!box) return;
  const p = st.pull;
  const l = st.last;
  if (p) {
    const pct = p.total ? Math.min(100, Math.round(((p.completed ?? 0) / p.total) * 100)) : null;
    box.replaceChildren(
      el(
        'div',
        { class: 'mod-progress oc-pullbox' },
        el('div', { class: 'oc-pull-head' }, el('b', { class: 'mono' }, p.model), el('span', { class: 'muted small' }, p.update ? ' mise à jour' : ' installation')),
        el('div', { class: 'mod-progress-msg' }, `${p.message}${pct !== null ? ` — ${pct} % (${fmtSize(p.completed ?? 0)} / ${fmtSize(p.total ?? 0)})` : ''}`),
        el('div', { class: 'progress' }, el('div', { class: `progress-bar ${pct === null ? 'indeterminate' : ''}`, style: pct === null ? undefined : `width:${pct}%` })),
        el('div', { class: 'mod-actions' }, el('button', { type: 'button', id: 'oc-cancel', class: 'btn danger small', onclick: () => void hub().cancelOllamaModel().catch((e) => say(cleanErr(e), false)) }, 'Annuler')),
      ),
    );
  } else if (l) {
    const ok = l.state === 'done';
    box.replaceChildren(
      el(
        'div',
        { class: `oc-result ${ok ? 'ok' : 'err'}`, id: 'oc-result' },
        ok ? '✓' : icon('warn', 14),
        ` ${l.message}`,
        el('button', { type: 'button', class: 'btn ghost small', onclick: () => ((st.last = null), renderPull()) }, 'OK'),
      ),
    );
  } else {
    box.replaceChildren();
  }
}

// ---------- Installation (avec confirmations en ligne) ----------

async function startInstall(name: string, update = false, sizeBytes?: number): Promise<void> {
  if (!st.deps || pulling()) return;
  st.busyName = name;
  try {
    const check = await hub().ollamaModelCheck(name, sizeBytes);
    if (!check.valid) {
      st.free.error = check.error ?? 'Nom de modèle invalide.';
      renderFreeResult();
      return;
    }
    if (check.diskShort) {
      st.last = { model: check.name, state: 'error', message: `Pas assez de place sur le disque pour « ${check.name} » (${fmtGb(check.sizeGb ?? 0)} à télécharger). Libère de l’espace puis réessaie.` };
      st.pending = null;
      renderPull();
      renderConfirm();
      return;
    }
    if (check.big || check.fit.level === 'toobig') {
      st.pending = { name: check.name, update, check };
      renderConfirm();
      return;
    }
    await runInstall(check.name, update);
  } catch (err) {
    st.last = { model: name, state: 'error', message: cleanErr(err) };
    renderPull();
  } finally {
    st.busyName = '';
  }
}

async function runInstall(name: string, update: boolean): Promise<void> {
  st.pending = null;
  st.last = null;
  st.pull = { model: name, state: 'queued', message: 'En attente…', update: update || undefined };
  renderPull();
  renderConfirm();
  renderCatalog();
  renderInstalled();
  try {
    await hub().installOllamaModel(name, update);
  } catch (err) {
    // L'événement 'ollamaPull' (état error) a déjà affiché le message ; sinon on l'affiche ici.
    if (!st.last) {
      st.pull = null;
      st.last = { model: name, state: 'error', message: cleanErr(err) };
      renderPull();
    }
  }
}

function renderConfirm(): void {
  const box = $('oc-confirm');
  if (!box) return;
  const p = st.pending;
  if (!p) {
    box.replaceChildren();
    return;
  }
  const c = p.check;
  const reasons: string[] = [];
  if (c.big) reasons.push(`Ce modèle pèse ${fmtGb(c.sizeGb ?? 0)} : le téléchargement sera long et prendra beaucoup de place.`);
  if (c.fit.level === 'toobig') reasons.push(`Il est trop gros pour la carte graphique de ce PC : ${c.fit.detail}`);
  box.replaceChildren(
    el(
      'div',
      { class: 'mod-note oc-confirm', id: 'oc-confirm-box' },
      el('div', {}, el('b', { class: 'mono' }, p.name)),
      ...reasons.map((r) => el('div', {}, r)),
      el(
        'div',
        { class: 'mod-actions' },
        el('button', { type: 'button', id: 'oc-confirm-go', class: 'btn small primary', onclick: () => void runInstall(p.name, p.update) }, 'Télécharger quand même'),
        el('button', { type: 'button', id: 'oc-confirm-no', class: 'btn ghost small', onclick: () => ((st.pending = null), renderConfirm()) }, 'Annuler'),
      ),
    ),
  );
}

// ---------- Liste choisie ----------

function renderCatalog(): void {
  const box = $('oc-catalog');
  if (!box) return;
  const running = !!st.state?.running;
  const busy = pulling();
  const groups = OLLAMA_CATALOG_GROUPS.map((g, i) => {
    const models = OLLAMA_CATALOG.filter((m) => m.group === g.id);
    const rows = models.map((m) => {
      const fit = fitFor(m.vramGb, hw());
      const installed = isInstalled(m.name);
      const caps = [m.vision ? 'images' : '', m.tools ? 'outils' : '', m.thinking ? 'réflexion' : ''].filter(Boolean);
      return el(
        'div',
        { class: `oc-model ${installed ? 'installed' : ''}`, 'data-model': m.name },
        el(
          'div',
          { class: 'oc-model-main' },
          el(
            'div',
            { class: 'oc-model-top' },
            el('b', { class: 'mono oc-model-name' }, m.name),
            el('span', { class: 'tag' }, fmtGb(m.sizeGb)),
            fitBadge(fit),
            ...caps.map((c) => el('span', { class: 'tag oc-cap' }, c)),
          ),
          el('div', { class: 'oc-model-desc' }, m.description),
          el('div', { class: 'muted small' }, `Mémoire vidéo ≈ ${fmtGb(m.vramGb)} · contexte ${m.contextK} k · licence ${m.license}`),
        ),
        installed
          ? el('span', { class: 'mod-state installed' }, 'Installé')
          : el(
              'button',
              {
                type: 'button',
                class: 'btn small oc-install',
                disabled: busy || !running,
                title: !running ? 'Ollama n’est pas démarré.' : busy ? 'Un téléchargement est déjà en cours.' : `Télécharger ${m.name}`,
                onclick: () => void startInstall(m.name),
              },
              `Installer (${fmtGb(m.sizeGb)})`,
            ),
      );
    });
    return el('details', { class: 'oc-group', 'data-group': g.id, open: i === 0 }, el('summary', {}, el('b', {}, g.label), el('span', { class: 'muted small' }, ` — ${g.hint} (${models.length})`)), ...rows);
  });
  // Les groupes ouverts le restent d'un rendu à l'autre.
  const open = new Set([...box.querySelectorAll<HTMLDetailsElement>('details[open]')].map((d) => d.dataset.group));
  box.replaceChildren(...groups);
  if (open.size) for (const d of box.querySelectorAll<HTMLDetailsElement>('details')) d.open = open.has(d.dataset.group);
}

// ---------- Champ libre ----------

function onFreeInput(e: Event): void {
  st.free.text = (e.target as HTMLInputElement).value;
  st.free.check = null;
  st.free.error = '';
  window.clearTimeout(freeTimer);
  const text = st.free.text.trim();
  if (!text) {
    renderFreeResult();
    return;
  }
  // Validation immédiate (sans réseau), puis vérification complète (taille, VRAM, déjà installé) un instant après.
  const parsed = parseOllamaModelName(text);
  if (!parsed.ok) st.free.error = parsed.error;
  renderFreeResult();
  if (!parsed.ok) return;
  const seq = ++freeSeq;
  freeTimer = window.setTimeout(async () => {
    try {
      const check = await hub().ollamaModelCheck(parsed.name);
      if (seq !== freeSeq) return;
      st.free.check = check;
      st.free.error = check.valid ? '' : (check.error ?? 'Nom de modèle invalide.');
    } catch (err) {
      if (seq !== freeSeq) return;
      st.free.error = cleanErr(err);
    }
    renderFreeResult();
  }, 250);
}

function renderFreeResult(): void {
  const box = $('oc-free-result');
  const btn = $('oc-free-install') as HTMLButtonElement | null;
  if (!box) return;
  const text = st.free.text.trim();
  const parsed = text ? parseOllamaModelName(text) : null;
  const valid = !!parsed?.ok && !st.free.error;
  if (btn) {
    btn.disabled = !valid || pulling() || !st.state?.running;
    btn.title = !text ? 'Écris d’abord un nom de modèle.' : !valid ? 'Ce nom n’est pas valide.' : !st.state?.running ? 'Ollama n’est pas démarré.' : pulling() ? 'Un téléchargement est déjà en cours.' : '';
  }
  if (!text) {
    box.replaceChildren();
    return;
  }
  if (!valid) {
    box.replaceChildren(el('div', { class: 'oc-free-err', id: 'oc-free-err' }, icon('warn', 13), ` ${st.free.error || (parsed && !parsed.ok ? parsed.error : 'Nom de modèle invalide.')}`));
    return;
  }
  const c = st.free.check;
  if (!c) {
    box.replaceChildren(el('div', { class: 'muted small' }, 'Vérification…'));
    return;
  }
  box.replaceChildren(
    el(
      'div',
      { class: 'oc-free-ok', id: 'oc-free-ok' },
      el('b', { class: 'mono' }, c.name),
      ' ',
      c.sizeGb !== undefined ? el('span', { class: 'tag' }, `${fmtGb(c.sizeGb)}`) : null,
      ' ',
      fitBadge(c.fit),
      c.installed ? el('span', { class: 'mod-state installed' }, 'Déjà installé') : null,
      c.kind === 'hf' ? el('span', { class: 'muted small' }, ' Hugging Face : taille connue seulement via la recherche ci-dessous.') : null,
      c.diskShort ? el('div', { class: 'mod-reason' }, icon('warn', 13), ' Pas assez de place libre sur le disque.') : null,
    ),
  );
}

async function installFree(): Promise<void> {
  const text = st.free.text.trim();
  if (!text) return;
  const parsed = parseOllamaModelName(text);
  if (!parsed.ok) {
    st.free.error = parsed.error;
    renderFreeResult();
    return;
  }
  await startInstall(parsed.name, st.free.check?.installed === true);
}

// ---------- Hugging Face ----------

async function searchHf(): Promise<void> {
  const input = $('oc-hf-input') as HTMLInputElement | null;
  const q = input?.value.trim() ?? '';
  st.hf = { hits: null, loading: true, error: '', repo: '', quants: null, quantsLoading: false };
  renderHf();
  try {
    st.hf.hits = await hub().searchHfModels(q);
  } catch (err) {
    st.hf.error = cleanErr(err);
  }
  st.hf.loading = false;
  renderHf();
}

async function openRepo(repo: string): Promise<void> {
  st.hf.repo = repo;
  st.hf.quants = null;
  st.hf.quantsLoading = true;
  st.hf.error = '';
  renderHf();
  try {
    const quants = await hub().hfRepoQuants(repo);
    // Badge « tient en VRAM » de chaque quantification, d'après la taille annoncée par Hugging Face.
    const checks = await Promise.all(quants.map((q) => hub().ollamaModelCheck(q.name, q.sizeBytes).catch(() => null)));
    if (st.hf.repo !== repo) return;
    st.hf.quants = quants.map((quant, i) => ({ quant, check: checks[i] }));
  } catch (err) {
    if (st.hf.repo === repo) st.hf.error = cleanErr(err);
  }
  st.hf.quantsLoading = false;
  renderHf();
}

function renderHf(): void {
  const box = $('oc-hf-result');
  if (!box) return;
  const h = st.hf;
  const search = $('oc-hf-search') as HTMLButtonElement | null;
  if (search) search.disabled = h.loading;
  const parts: Node[] = [];
  if (h.loading) parts.push(el('div', { class: 'muted small' }, 'Recherche…'));
  if (h.error) parts.push(el('div', { class: 'oc-free-err' }, icon('warn', 13), ` ${h.error}`));
  if (h.repo) {
    const busy = pulling() || !st.state?.running;
    parts.push(
      el(
        'div',
        { class: 'oc-quants', id: 'oc-quants' },
        el('div', { class: 'oc-model-top' }, el('b', { class: 'mono' }, h.repo), el('button', { type: 'button', class: 'btn ghost small', onclick: () => ((st.hf.repo = ''), (st.hf.quants = null), (st.hf.error = ''), renderHf()) }, '← Retour aux résultats')),
        h.quantsLoading ? el('div', { class: 'muted small' }, 'Lecture des quantifications…') : null,
        h.quants && !h.quants.length ? el('div', { class: 'muted small' }, 'Aucune quantification utilisable dans ce dépôt.') : null,
        ...(h.quants ?? []).map(({ quant, check }) =>
          el(
            'div',
            { class: 'oc-quant', 'data-name': quant.name },
            el('b', { class: 'mono' }, quant.quant),
            el('span', { class: 'tag' }, fmtSize(quant.sizeBytes)),
            check ? fitBadge(check.fit) : null,
            check?.installed ? el('span', { class: 'mod-state installed' }, 'Installé') : null,
            el('span', { class: 'mod-spacer' }),
            check?.installed
              ? null
              : el(
                  'button',
                  {
                    type: 'button',
                    class: 'btn small oc-install',
                    disabled: busy,
                    title: busy ? 'Un téléchargement est déjà en cours (ou Ollama est arrêté).' : quant.name,
                    onclick: () => void startInstall(quant.name, false, quant.sizeBytes),
                  },
                  `Installer (${fmtSize(quant.sizeBytes)})`,
                ),
          ),
        ),
      ),
    );
  } else if (h.hits) {
    if (!h.hits.length) parts.push(el('div', { class: 'muted small' }, 'Aucun dépôt trouvé : essaie un autre mot.'));
    for (const hit of h.hits) {
      parts.push(
        el(
          'div',
          { class: 'oc-hit', 'data-repo': hit.repo },
          el('b', { class: 'mono' }, hit.repo),
          el('span', { class: 'muted small' }, `${hit.downloads.toLocaleString('fr-FR')} téléchargements · ${hit.likes.toLocaleString('fr-FR')} j’aime`),
          el('span', { class: 'mod-spacer' }),
          el('button', { type: 'button', class: 'btn ghost small', onclick: () => void openRepo(hit.repo) }, 'Voir les quantifications ›'),
        ),
      );
    }
  }
  box.replaceChildren(...parts);
}

// ---------- Modèles installés ----------

function renderInstalled(): void {
  const box = $('oc-installed');
  if (!box) return;
  const s = st.state;
  if (!s) {
    box.replaceChildren(el('div', { class: 'muted small' }, st.loadError || 'Lecture des modèles installés…'));
    return;
  }
  if (!s.running) {
    box.replaceChildren(el('div', { class: 'muted small' }, 'Liste indisponible tant qu’Ollama est arrêté.'));
    return;
  }
  if (!s.installed.length) {
    box.replaceChildren(el('div', { class: 'muted small' }, 'Aucun modèle installé pour l’instant : choisis-en un dans la liste ci-dessus.'));
    return;
  }
  const busy = pulling();
  box.replaceChildren(
    ...s.installed.map((m) => {
      const confirming = st.confirmDelete === m.name;
      return el(
        'div',
        { class: 'oc-inst', 'data-model': m.name },
        el(
          'div',
          { class: 'oc-inst-row' },
          el('b', { class: 'mono oc-model-name' }, m.name),
          el('span', { class: 'tag' }, fmtSize(m.sizeBytes)),
          m.vision ? el('span', { class: 'tag oc-cap' }, 'images') : null,
          m.embedding ? el('span', { class: 'tag oc-cap' }, 'recherche par le sens') : null,
          m.usedBy.length ? el('span', { class: 'muted small' }, `utilisé par : ${m.usedBy.join(', ')}`) : null,
          el('span', { class: 'mod-spacer' }),
          confirming
            ? el(
                'span',
                { class: 'oc-confirm-inline' },
                el('span', { class: 'mod-reason' }, `Supprimer ${m.name} (${fmtSize(m.sizeBytes)}) ?`),
                el('button', { type: 'button', class: 'btn danger small oc-delete-yes', onclick: () => void doDelete(m) }, 'Supprimer'),
                el('button', { type: 'button', class: 'btn ghost small oc-delete-no', onclick: () => ((st.confirmDelete = ''), renderInstalled()) }, 'Annuler'),
              )
            : el(
                'span',
                { class: 'oc-inst-actions' },
                m.embedding ? null : el('button', { type: 'button', class: `btn ghost small oc-use ${st.useFor === m.name ? 'active' : ''}`, onclick: () => ((st.useFor = st.useFor === m.name ? '' : m.name), renderInstalled()) }, 'Utiliser pour…'),
                el('button', { type: 'button', class: 'btn ghost small oc-update', disabled: busy, title: busy ? 'Un téléchargement est déjà en cours.' : 'Cherche une version plus récente de ce modèle (ne retélécharge que ce qui a changé).', onclick: () => void startInstall(m.name, true) }, 'Mettre à jour'),
                el('button', { type: 'button', class: 'btn ghost small oc-delete', onclick: () => ((st.confirmDelete = m.name), renderInstalled()) }, 'Supprimer'),
              ),
        ),
        st.useFor === m.name && !m.embedding ? usePanel(m) : null,
      );
    }),
  );
}

async function doDelete(m: InstalledOllamaModel): Promise<void> {
  st.confirmDelete = '';
  try {
    await hub().deleteOllamaModel(m.name);
    say(`${m.name} supprimé.`, true);
    if (st.useFor === m.name) st.useFor = '';
  } catch (err) {
    st.last = { model: m.name, state: 'error', message: cleanErr(err) };
    renderPull();
  }
  await refresh();
}

// ---------- « Utiliser pour… » ----------

function usePanel(m: InstalledOllamaModel): HTMLElement {
  const ollamaRoles = st.roles.filter((r) => r.providerId === 'ollama' && (r.id !== 'observateur' || m.vision));
  const nameInput = el('input', { type: 'text', class: 'oc-input oc-newname', placeholder: 'Nom du nouvel agent', maxlength: 60, 'aria-label': 'Nom du nouvel agent' });
  const create = () => void assign(m, { newAgentName: nameInput.value.trim() }, nameInput.value.trim() || 'le nouvel agent');
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      create();
    }
  });
  return el(
    'div',
    { class: 'oc-use-panel' },
    el('div', { class: 'small' }, st.fresh === m.name ? `${m.name} est installé. Qu’en faire ?` : `Utiliser ${m.name} pour…`),
    ollamaRoles.length
      ? el(
          'div',
          { class: 'oc-row oc-use-roles' },
          ...ollamaRoles.map((r) =>
            el('button', { type: 'button', class: 'btn small oc-use-role', 'data-role': r.id, title: r.model && sameModel(r.model, m.name) ? 'Cet agent utilise déjà ce modèle.' : `L’agent « ${r.name} » répondra avec ${m.name}.`, disabled: !!r.model && sameModel(r.model, m.name), onclick: () => void assign(m, { roleId: r.id }, r.name) }, r.name),
          ),
        )
      : el('div', { class: 'muted small' }, 'Aucun agent Ollama pour l’instant.'),
    !m.vision ? el('div', { class: 'muted small' }, 'L’Observateur n’apparaît que pour un modèle qui lit les images.') : null,
    el('div', { class: 'oc-row' }, nameInput, el('button', { type: 'button', class: 'btn small oc-use-new', onclick: create }, 'Créer un agent avec ce modèle')),
    el('div', { class: 'muted small oc-use-menu' }, 'Sans agent : ce modèle est déjà proposé dans les menus de choix de modèle (discussion, agents) — choisis-le directement dans le menu « Modèle ».'),
  );
}

async function assign(m: InstalledOllamaModel, target: { roleId: string } | { newAgentName: string }, label: string): Promise<void> {
  try {
    await hub().useOllamaModel(m.name, target);
    say('roleId' in target ? `« ${label} » répond maintenant avec ${m.name}.` : `Agent « ${label} » créé avec ${m.name}.`, true);
    st.fresh = '';
    st.useFor = '';
  } catch (err) {
    say(cleanErr(err), false);
  }
  await refresh();
}

