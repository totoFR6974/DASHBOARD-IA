// Test visuel des coffres liés (`--smoke=linked`, avec HUB_SMOKE_DIR=smoke-linked et HUB_DATA_DIR vers un dossier de test).
// Aucune IA appelée. Le « coffre existant » est un faux coffre Obsidian créé à côté du dossier de test ; la boîte de
// dialogue native est remplacée par HUB_SMOKE_PICK (smoke uniquement) et confirm() est simulé dans la page.
// 1. Réglages › Base de connaissances › « Ajouter un coffre existant… » : fenêtre (nom proposé = nom du dossier,
//    coffre Obsidian détecté, nombre de notes), nom modifié, ajout ; rien n'est écrit dans le coffre ;
// 2. onglet Connaissances : badges « coffre lié » / « lecture seule », bandeau, aucune création ni édition ;
// 3. refus propre d'un dossier déjà ajouté ; 4. dossier introuvable : « Localiser » / « Retirer » ;
// 5. case « Autoriser le hub à écrire » (confirmation) ; 6. retrait : la confirmation dit que les fichiers ne sont jamais
//    touchés, et ils ne le sont pas.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Hub } from './hub';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Empreinte de tout l'arbre (chemins + tailles + dates) : doit rester identique tant que le coffre est en lecture seule. */
function snapshot(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(`${r}/`, ...snapshot(dir, r));
    else out.push(`${r}|${statSync(join(dir, r)).size}|${statSync(join(dir, r)).mtimeMs}`);
  }
  return out.sort();
}

export async function smokeLinked(outDir: string, shot: (name: string) => Promise<void>, js: (code: string) => Promise<any>): Promise<void> {
  const hub = (globalThis as { __hubSmoke?: Hub }).__hubSmoke;
  if (!hub) throw new Error('Hub de test introuvable');
  let failures = 0;
  const check = (ok: boolean, label: string) => {
    console.log(`${ok ? '  ✔' : '  ✘'} ${label}`);
    if (!ok) failures++;
  };
  const root = join(outDir, '..', `${basename(outDir)}-coffre`);
  rmSync(root, { recursive: true, force: true });
  const vault = join(root, 'Mon Coffre Test');
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  mkdirSync(join(vault, 'Recettes'), { recursive: true });
  writeFileSync(join(vault, '.obsidian', 'app.json'), '{}');
  writeFileSync(join(vault, 'Accueil.md'), '# Accueil\n\nBienvenue dans mon coffre.\n');
  writeFileSync(join(vault, 'Recettes', 'Tarte.md'), '# Tarte\n\nLe secret de la tarte est la cannelle.\n');
  writeFileSync(join(vault, 'Recettes', 'Gros.md'), 'x'.repeat(3 * 1024 * 1024));
  const before = snapshot(vault);
  check(!!process.env.HUB_OBSIDIAN_CONFIG && process.env.HUB_OBSIDIAN_CONFIG.startsWith(outDir), 'obsidian.json de test isolé');
  process.env.HUB_SMOKE_PICK = vault;

  // Remplace confirm() de la page : mémorise le texte et répond selon window.__confirmAnswer.
  await js(`(() => { window.__confirms = []; window.__confirmAnswer = true; window.alert = (m) => { window.__alerts.push(String(m)); }; window.__alerts = []; window.confirm = (m) => { window.__confirms.push(String(m)); return window.__confirmAnswer; }; return true; })()`);

  // ---------- 1. Ajout depuis les Réglages ----------
  console.log('Ajout depuis Réglages');
  const modal = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('.tabs button[data-view="settings"]').click();
    for (let i = 0; i < 60 && !document.getElementById('lv-add-settings'); i++) await sleep(150);
    document.getElementById('lv-add-settings').scrollIntoView({ block: 'center' });
    await sleep(300);
    document.getElementById('lv-add-settings').click();
    for (let i = 0; i < 60 && !document.getElementById('lv-modal'); i++) await sleep(150);
    await sleep(300);
    return { name: document.getElementById('lv-name')?.value, kind: document.getElementById('lv-kind')?.textContent, count: document.getElementById('lv-count')?.textContent, text: document.getElementById('lv-modal')?.innerText };
  })()`);
  console.log(`Fenêtre : ${JSON.stringify(modal)}`);
  check(modal?.name === 'Mon Coffre Test', 'nom proposé = nom du dossier');
  check(/Obsidian détecté/.test(modal?.kind ?? ''), 'coffre Obsidian détecté');
  check(/^2 notes/.test(modal?.count ?? ''), `2 notes annoncées, fichier de 3 Mo ignoré (${modal?.count?.slice(0, 20)})`);
  check(/Le dossier reste à sa place/.test(modal?.text ?? '') && /lecture seule/.test(modal?.text ?? ''), 'la fenêtre dit que rien n’est copié et que c’est en lecture seule');
  await shot('lv-1-fenetre-ajout');

  await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const n = document.getElementById('lv-name');
    n.value = 'Cuisine';
    n.dispatchEvent(new Event('input'));
    document.getElementById('lv-confirm').click();
    for (let i = 0; i < 60 && document.getElementById('lv-modal'); i++) await sleep(100);
    await sleep(800);
    return true;
  })()`);
  const bases = hub.listKnowledgeBases();
  const lb = bases.find((b) => b.linked);
  check(!!lb && lb.name === 'Cuisine' && lb.readOnly === true && lb.obsidian === true && lb.noteCount === 2, `coffre lié enregistré (${lb?.id}, lecture seule, 2 notes)`);
  check(JSON.stringify(snapshot(vault)) === JSON.stringify(before), 'rien n’a été écrit dans le coffre (arbre identique, pas de .hub-base.json)');
  const card = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await sleep(400);
    const item = document.querySelector('.lv-item');
    item?.scrollIntoView({ block: 'center' });
    await sleep(200);
    return { text: item?.innerText.replace(/\\s+/g, ' ').trim(), writable: item?.querySelector('.lv-writable')?.checked };
  })()`);
  console.log(`Carte des Réglages : ${JSON.stringify(card)}`);
  check(/Cuisine/.test(card?.text ?? '') && /coffre lié/.test(card?.text ?? '') && /lecture seule/.test(card?.text ?? '') && card?.writable === false, 'Réglages : carte avec badges « coffre lié » et « lecture seule », écriture non autorisée');
  await shot('lv-2-reglages');

  // ---------- 2. Onglet Connaissances ----------
  console.log('Onglet Connaissances');
  const kn = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('.tabs button[data-view="knowledge"]').click();
    await sleep(600);
    const sel = document.getElementById('kn-base');
    const labels = [...sel.options].map((o) => o.textContent);
    const opt = [...sel.options].find((o) => /Cuisine/.test(o.textContent));
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change'));
    for (let i = 0; i < 60 && !document.getElementById('lv-banner'); i++) await sleep(150);
    await sleep(400);
    return { labels, badges: [...document.querySelectorAll('.kn-head .lv-badge')].map((b) => b.textContent), banner: document.getElementById('lv-banner')?.textContent, newDisabled: document.getElementById('kn-new-btn').disabled, hasAdd: !!document.getElementById('kn-add-linked'), items: document.querySelectorAll('#kn-results .kn-note, #kn-results [data-path]').length };
  })()`);
  console.log(`Connaissances : ${JSON.stringify(kn)}`);
  check(kn?.labels?.some((l: string) => /Cuisine · coffre lié, lecture seule \(2\)/.test(l)), 'sélecteur : « Cuisine · coffre lié, lecture seule (2) »');
  check(kn?.badges?.includes('coffre lié') && kn?.badges?.includes('lecture seule'), 'badges « coffre lié » et « lecture seule » dans l’en-tête');
  check(/lecture seule/.test(kn?.banner ?? '') && kn?.newDisabled === true && kn?.hasAdd === true, 'bandeau lecture seule, « + Note » désactivé, bouton d’ajout présent');
  await shot('lv-3-connaissances');

  const open = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const find = () => [...document.querySelectorAll('.kn-note')].find((e) => /Tarte/.test(e.textContent));
    if (!find()) { [...document.querySelectorAll('.kn-dir')].find((e) => /Recettes/.test(e.textContent))?.click(); await sleep(400); }
    find()?.click();
    for (let i = 0; i < 40 && !document.getElementById('kn-path'); i++) await sleep(150);
    await sleep(500);
    return { path: document.getElementById('kn-path')?.value, readonly: document.getElementById('kn-path')?.readOnly, editor: !!document.getElementById('kn-editor'), del: !!document.getElementById('kn-delete'), preview: document.getElementById('kn-preview')?.textContent };
  })()`);
  console.log(`Note ouverte : ${JSON.stringify(open)}`);
  check(open?.editor === false && open?.del === false && open?.readonly === true && /cannelle/.test(open?.preview ?? ''), 'une note s’ouvre en aperçu : pas d’éditeur, pas de suppression');
  await shot('lv-4-note-lecture-seule');

  // Recherche par mot-clé dans la base liée
  const hits = hub.searchNotes('cannelle', lb!.id);
  check(hits.length >= 1 && hits[0].path.endsWith('Tarte.md'), 'recherche dans le coffre lié');

  // ---------- 3. Refus : déjà ajouté ----------
  console.log('Refus d’un dossier déjà ajouté');
  const dup = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById('kn-add-linked').click();
    for (let i = 0; i < 60 && !document.getElementById('lv-modal'); i++) await sleep(150);
    await sleep(300);
    return { problem: document.getElementById('lv-problem')?.textContent, confirm: !!document.getElementById('lv-confirm') };
  })()`);
  console.log(`Doublon : ${JSON.stringify(dup)}`);
  check(/déjà ajouté/.test(dup?.problem ?? '') && dup?.confirm === false, 'dossier déjà ajouté : refus clair, pas de bouton d’ajout');
  await shot('lv-5-refus');
  await js(`(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await sleep(300); return !document.getElementById('lv-modal'); })()`);

  // ---------- 4. Dossier introuvable ----------
  console.log('Coffre introuvable');
  const moved = join(root, 'Mon Coffre Test (déplacé)');
  renameSync(vault, moved);
  const miss = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('.tabs button[data-view="chat"]').click();
    await sleep(300);
    document.querySelector('.tabs button[data-view="knowledge"]').click();
    await sleep(800);
    const sel = document.getElementById('kn-base');
    sel.value = [...sel.options].find((o) => /Cuisine/.test(o.textContent)).value;
    sel.dispatchEvent(new Event('change'));
    for (let i = 0; i < 60 && !document.getElementById('lv-banner-locate'); i++) await sleep(150);
    await sleep(400);
    return { banner: document.getElementById('lv-banner')?.textContent, badges: [...document.querySelectorAll('.kn-head .lv-badge')].map((b) => b.textContent), locate: !!document.getElementById('lv-banner-locate'), remove: !!document.getElementById('lv-banner-remove') };
  })()`);
  console.log(`Introuvable : ${JSON.stringify(miss)}`);
  check(miss?.locate === true && miss?.remove === true && miss?.badges?.includes('introuvable') && /introuvable/.test(miss?.banner ?? ''), 'bandeau « introuvable » avec Localiser et Retirer, sans plantage');
  await shot('lv-6-introuvable');
  process.env.HUB_SMOKE_PICK = moved;
  await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById('lv-banner-locate').click();
    for (let i = 0; i < 60 && document.getElementById('lv-banner-locate'); i++) await sleep(150);
    await sleep(600);
    return true;
  })()`);
  const lb2 = hub.listKnowledgeBases().find((b) => b.linked)!;
  check(lb2.id === lb!.id && !lb2.missing && lb2.dir === moved && lb2.noteCount === 2, 'Localiser : même coffre retrouvé au nouvel emplacement (même id)');

  // ---------- 5. Autoriser l'écriture ----------
  console.log('Autoriser le hub à écrire');
  const w = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__confirms = [];
    document.querySelector('.tabs button[data-view="settings"]').click();
    for (let i = 0; i < 60 && !document.querySelector('.lv-writable'); i++) await sleep(150);
    await sleep(500);
    window.__confirmAnswer = false;
    const c = document.querySelector('.lv-writable');
    c.click();
    await sleep(500);
    const refused = { checked: document.querySelector('.lv-writable').checked, asked: window.__confirms.length };
    window.__confirmAnswer = true;
    document.querySelector('.lv-writable').click();
    await sleep(800);
    return { refused, msg: window.__confirms[window.__confirms.length - 1], checked: document.querySelector('.lv-writable').checked };
  })()`);
  console.log(`Écriture : ${JSON.stringify({ refused: w?.refused, checked: w?.checked })}`);
  check(w?.refused?.asked === 1 && w?.refused?.checked === false, 'confirmation demandée ; refusée → la case reste décochée');
  check(w?.checked === true && hub.listKnowledgeBases().find((b) => b.linked)?.readOnly === false, 'confirmée → écriture autorisée');
  hub.writeNote('Notes/Ajout.md', '# Ajout\n', lb!.id);
  check(existsSync(join(moved, 'Notes', 'Ajout.md')), 'écriture possible une fois autorisée');
  await shot('lv-7-ecriture-autorisee');
  await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('.lv-writable').click();
    await sleep(800);
    return true;
  })()`);
  check(hub.listKnowledgeBases().find((b) => b.linked)?.readOnly === true, 'décochée → de nouveau en lecture seule (sans confirmation)');

  // ---------- 6. Retrait ----------
  console.log('Retrait');
  const afterRemoveBefore = snapshot(moved);
  const rem = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__confirms = [];
    window.__confirmAnswer = false;
    [...document.querySelectorAll('.lv-item button')].find((b) => b.textContent === 'Retirer').click();
    await sleep(500);
    const cancelled = { asked: window.__confirms.length, text: window.__confirms[0] };
    window.__confirmAnswer = true;
    [...document.querySelectorAll('.lv-item button')].find((b) => b.textContent === 'Retirer').click();
    for (let i = 0; i < 60 && document.querySelector('.lv-item'); i++) await sleep(150);
    await sleep(500);
    return { cancelled, left: document.querySelectorAll('.lv-item').length };
  })()`);
  console.log(`Retrait : ${JSON.stringify({ asked: rem?.cancelled?.asked, left: rem?.left })}`);
  console.log(`Texte de confirmation : ${rem?.cancelled?.text?.replace(/\n+/g, ' | ')}`);
  check(/JAMAIS touchés/.test(rem?.cancelled?.text ?? ''), 'la confirmation écrit que les fichiers ne sont jamais touchés');
  check(rem?.left === 0 && !hub.listKnowledgeBases().some((b) => b.linked), 'coffre oublié par le hub');
  check(JSON.stringify(snapshot(moved)) === JSON.stringify(afterRemoveBefore) && readFileSync(join(moved, 'Recettes', 'Tarte.md'), 'utf8').includes('cannelle'), 'les fichiers du coffre sont intacts après le retrait');
  await shot('lv-8-retire');

  await wait(200);
  console.log(`LINKED vérification : ${failures ? `ÉCHEC (${failures})` : 'OK'}`);
  if (failures) throw new Error(`${failures} vérification(s) en échec`);
}
