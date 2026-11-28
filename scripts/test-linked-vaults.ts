// Tests des coffres liés (« Ajouter un coffre existant ») : `npm run test:linked`.
// Un coffre factice (dossier temporaire avec .obsidian/, notes, sous-dossier, .trash/, gros fichier, lien vers l'extérieur)
// est branché sur un hub de test isolé (dossier de données temporaire). On vérifie : ajout et refus des dossiers interdits,
// lecture seule (arborescence identique octet pour octet), exclusions, chercher_notes, retrait sans toucher aux fichiers,
// coffre introuvable puis « Localiser ». Aucune IA appelée (faux serveur d'embeddings local), aucun vrai coffre ni vrai %APPDATA%.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { KNOWLEDGE_READ_ONLY } from '../src/main/knowledge';
import { readMarker } from '../src/main/vault-sync';
import type { Conversation } from '../src/shared/types';

let failures = 0;
function check(ok: boolean, label: string): void {
  console.log(`${ok ? '  ✔' : '  ✘'} ${label}`);
  if (!ok) failures++;
}
function throwsWith(fn: () => unknown, part: string): boolean {
  try {
    fn();
  } catch (err: any) {
    return String(err?.message ?? err).includes(part);
  }
  return false;
}

const tmp = mkdtempSync(join(tmpdir(), 'hub-test-linked-'));
process.env.HUB_DATA_DIR = join(tmp, 'app', 'data'); // garde-fou : jamais le vrai dossier de données

/** Empreinte de tout un dossier (fichiers : contenu + date, dossiers vides, liens : cible) : « identique octet pour octet ». */
function tree(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out.push(`L ${p} -> ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        out.push(`D ${p}`);
        walk(p);
      } else out.push(`F ${p} ${st.size} ${st.mtimeMs} ${createHash('sha1').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(dir);
  return out.sort().join('\n');
}

// ---------- Coffre factice ----------
const vault = join(tmp, 'Mon coffre');
const outside = join(tmp, 'dehors');
mkdirSync(join(vault, '.obsidian'), { recursive: true });
mkdirSync(join(vault, '.trash'), { recursive: true });
mkdirSync(join(vault, '.git'), { recursive: true });
mkdirSync(join(vault, 'node_modules', 'pkg'), { recursive: true });
mkdirSync(join(vault, 'Projets'), { recursive: true });
mkdirSync(join(vault, 'Vide'), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(vault, '.obsidian', 'app.json'), '{"x":1}');
writeFileSync(join(vault, '.obsidian', 'cache.md'), '# Cache\nzebracorn dans .obsidian\n');
writeFileSync(join(vault, '.trash', 'vieille.md'), '# Vieille\nzebracorn à la corbeille\n');
writeFileSync(join(vault, '.git', 'x.md'), '# Git\nzebracorn dans git\n');
writeFileSync(join(vault, 'node_modules', 'pkg', 'readme.md'), '# Pkg\nzebracorn dans node_modules\n');
writeFileSync(join(vault, 'Accueil.md'), '# Accueil du coffre\nBienvenue dans mon coffre de notes.\n');
writeFileSync(join(vault, 'Projets', 'Roblox.md'), '# Roblox\n\nLe zebracorn est la mascotte du jeu de récolte.\n\nAutre paragraphe sans rapport.\n');
writeFileSync(join(vault, 'Projets', 'liste.txt'), 'zebracorn en texte brut, pas une note');
writeFileSync(join(vault, 'gros.md'), `# Gros\n${'zebracorn remplissage '.repeat(110000)}\n`); // > 2 Mo
writeFileSync(join(outside, 'secret.md'), '# Secret\nzebracorn hors du coffre\n');
let linkMade = false;
try {
  symlinkSync(outside, join(vault, 'sortie'), 'junction'); // jonction : pas de droits administrateur nécessaires
  linkMade = true;
} catch {
  /* pas de lien possible sur ce système : test ignoré */
}
const vaultBefore = tree(vault);
const outsideBefore = tree(outside);

/** Faux Ollama : /api/embed renvoie un vecteur déterministe (sac de mots) ; aucun modèle, aucun réseau. */
function fakeOllama(): Promise<{ server: Server; url: string }> {
  const vec = (text: string): number[] => {
    const v = new Array(64).fill(0);
    for (const w of text.toLowerCase().split(/[^a-zà-ÿ0-9]+/).filter(Boolean)) v[createHash('md5').update(w).digest()[0] % 64] += 1;
    return v;
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/embed') {
        const input = JSON.parse(body || '{}').input;
        res.end(JSON.stringify({ embeddings: (Array.isArray(input) ? input : [input]).map((t: string) => vec(String(t))) }));
      } else res.end('{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as any).port}` })));
}

async function main(): Promise<void> {
  const ollama = await fakeOllama();
  const { Hub } = await import('../src/main/hub');
  const appDir = join(tmp, 'app');
  const dataDir = join(appDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  let hub = new Hub(dataDir, appDir, { claudeLogsRoot: join(tmp, 'logs') });
  hub.settings.ollamaUrl = ollama.url;
  const conv = (cwd: string, title: string): Conversation =>
    ({ id: `c-${title}`, title, cwd, agent: 'Discussion', participants: [{ providerId: 'ollama' }], providerSessions: {}, messages: [{ role: 'user', content: 'Bonjour', at: Date.UTC(2026, 10, 27, 10) }], createdAt: Date.UTC(2026, 10, 27, 10), updatedAt: Date.UTC(2026, 10, 27, 10) }) as unknown as Conversation;

  // ---------- Vérification et ajout ----------
  console.log('Inspection et ajout');
  const c = hub.checkLinkedVault(vault);
  check(!c.problem && c.obsidian && c.suggestedName === 'Mon coffre', `coffre Obsidian reconnu, nom proposé « ${c.suggestedName} »`);
  check(c.noteCount === 2, `notes comptées comme le hub les indexera : ${c.noteCount} (Accueil + Roblox)`);
  check(tree(vault) === vaultBefore, 'vérifier ne modifie rien');
  const added = hub.addLinkedVault(vault, 'Mes notes');
  check(added.linked === true && added.readOnly === true && added.name === 'Mes notes' && /^lv-[a-z0-9]+$/.test(added.id), `base liée créée (id stable ${added.id}, lecture seule)`);
  check(hub.settings.linkedVaults?.length === 1 && hub.settings.linkedVaults[0].path === vault && hub.settings.linkedVaults[0].readOnly === true, 'enregistrée dans les réglages du hub (chemin, nom, id, lecture seule)');
  check(tree(vault) === vaultBefore, 'AUCUN fichier ajouté dans le coffre (ni .hub-base.json, ni Accueil, ni Discussions/)');
  check(!readMarker(vault), 'pas de .hub-base.json');
  const id = added.id;
  const listed = hub.listKnowledgeBases().find((b) => b.id === id);
  check(!!listed && listed.linked === true && listed.readOnly === true && listed.missing === false && listed.obsidian === true && listed.noteCount === 2, 'apparaît dans la liste des bases avec ses badges (coffre lié, lecture seule)');
  check(hub.knowledgeInfo(id).linked === true && hub.knowledgeInfo(id).readOnly === true, 'knowledgeInfo : coffre lié, lecture seule');
  const second = hub.addLinkedVault(join(tmp, 'dehors'), 'Hors coffre');
  check(second.name === 'Hors coffre', 'un 2e coffre peut être ajouté');
  hub.removeLinkedVault(second.id);

  // ---------- Refus ----------
  console.log('\nRefus propres');
  const refuse = (path: string, label: string, part: string) => check(throwsWith(() => hub.addLinkedVault(path), part) && hub.settings.linkedVaults?.length === 1, label);
  refuse(vault, 'dossier déjà ajouté', 'déjà ajouté');
  refuse(join(vault, 'Projets'), 'sous-dossier d’un coffre déjà ajouté (même notes comptées deux fois)', 'chevauche');
  refuse(tmp, 'dossier qui contient un coffre déjà ajouté', 'chevauche');
  refuse(hub.vaultDir, 'la base Hub', 'base du hub');
  refuse(join(hub.vaultDir, 'Notes'), 'un dossier dans la base Hub', 'se trouve dans');
  mkdirSync(hub.knowledgeRootDir, { recursive: true });
  refuse(hub.knowledgeRootDir, 'le dossier des bases', 'base du hub');
  refuse(dataDir, 'le dossier de données du hub', 'données internes');
  refuse(appDir, 'le dossier qui contient les données du hub', 'contient');
  refuse(parse(vault).root, 'racine de disque', 'racine');
  refuse(homedir(), 'dossier personnel entier', 'personnel');
  refuse(join(tmp, 'absent'), 'dossier introuvable', 'introuvable');
  refuse(join(vault, 'Accueil.md'), 'un fichier au lieu d’un dossier', 'introuvable');
  refuse('Mon coffre', 'chemin relatif', 'chemin complet');
  refuse('', 'chemin vide', 'chemin complet');
  const hubBase = hub.listKnowledgeBases().find((b) => b.preset && b.id === 'hub')!;
  check(throwsWith(() => hub.addLinkedVault(join(tmp, 'dehors'), 'Hub'), 'déjà'), 'nom déjà pris (base Hub)');
  check(throwsWith(() => hub.addLinkedVault(join(tmp, 'dehors'), 'mes NOTES'), 'déjà'), 'nom déjà pris (autre coffre lié, sans tenir compte de la casse)');
  check(throwsWith(() => hub.addLinkedVault(join(tmp, 'dehors'), '   '.padEnd(3, ' ') + '\u0001'), 'nom'), 'nom vide refusé');
  const linkInHub = join(hub.vaultDir, '..', 'lien-vers-donnees');
  try {
    symlinkSync(dataDir, linkInHub, 'junction');
    refuse(linkInHub, 'lien (jonction) vers le dossier de données', 'données internes');
    rmSync(linkInHub, { recursive: false, force: true });
  } catch {
    /* pas de lien possible */
  }
  check(!!hubBase, 'la base Hub est intacte');

  // ---------- Exclusions ----------
  console.log('\nExclusions');
  const notes = hub.listNotes(id).map((n) => n.path);
  check(notes.join('|') === 'Accueil.md|Projets/Roblox.md', `seulement les .md utiles : ${notes.join(', ')}`);
  const hits = hub.searchNotes('zebracorn', id).map((h) => h.path);
  check(hits.join('|') === 'Projets/Roblox.md', `recherche : ne trouve que Projets/Roblox.md (${hits.join(', ')})`);
  check(hub.readNote('Projets/Roblox.md', id).includes('zebracorn'), 'lecture d’une note du coffre');
  check(throwsWith(() => hub.readNote('.trash/vieille.md', id), 'introuvable'), '.trash/ illisible');
  check(throwsWith(() => hub.readNote('.obsidian/cache.md', id), 'introuvable'), '.obsidian/ illisible');
  check(throwsWith(() => hub.readNote('.git/x.md', id), 'introuvable'), '.git/ illisible');
  check(throwsWith(() => hub.readNote('node_modules/pkg/readme.md', id), 'introuvable'), 'node_modules/ illisible');
  check(throwsWith(() => hub.readNote('gros.md', id), 'volumineuse'), 'fichier de plus de 2 Mo refusé');
  check(throwsWith(() => hub.readNote('../dehors/secret.md', id), 'refusé'), '« .. » refusé');
  if (linkMade) {
    check(!notes.some((p) => p.startsWith('sortie/')), 'lien vers l’extérieur : non parcouru');
    check(throwsWith(() => hub.readNote('sortie/secret.md', id), 'introuvable') || throwsWith(() => hub.readNote('sortie/secret.md', id), 'sort'), 'lien vers l’extérieur : lecture refusée (path-guard)');
  } else console.log('  (liens non testés sur ce système)');

  // ---------- Lecture seule ----------
  console.log('\nLecture seule');
  check(throwsWith(() => hub.writeNote('Nouvelle.md', 'x', id), 'lecture seule'), 'écrire une note : refusé');
  check(throwsWith(() => hub.writeNote('Accueil.md', 'écrasé', id), 'lecture seule'), 'écraser une note existante : refusé');
  check(throwsWith(() => hub.deleteNote('Accueil.md', id), 'lecture seule'), 'supprimer une note : refusé');
  const kb = hub.vaults.get(id);
  check(throwsWith(() => kb.writeRunReport({ id: 'r', title: 'T', goal: 'g', steps: [], createdAt: 1, status: 'done', cwd: tmp } as any, []), 'lecture seule'), 'compte rendu de workflow : refusé');
  check(throwsWith(() => kb.saveTemplate({ goal: 'g', steps: [{ id: 's', title: 't', roleId: 'r', instructions: 'i', dependsOn: [] }] } as any, 'Modèle'), 'lecture seule'), 'modèle de workflow : refusé');
  check(KNOWLEDGE_READ_ONLY.includes('lecture seule'), 'message clair');
  check(hub.vaults.allDirs().every((d) => d !== vault) && hub.vaults.allDirs().length >= 1, 'jamais proposé à l’inscription dans Obsidian');

  // ---------- chercher_notes ----------
  console.log('\nRecherche (chercher_notes, Ollama)');
  hub.settings.notesSearchAllBases = true;
  const out1 = await hub.searchNotesForAgent('', 'où est la mascotte zebracorn ?', 'Mes notes');
  check(out1.includes('Roblox.md') && !out1.includes('vieille.md') && !out1.includes('gros.md') && !out1.includes('secret.md'), 'chercher_notes sur le coffre lié (par son nom) : passage utile, rien d’exclu');
  const out2 = await hub.searchNotesForAgent('', 'zebracorn', id);
  check(out2.includes('Roblox.md'), 'chercher_notes par id');
  hub.settings.notesSearchAllBases = false;
  const lc = conv(hub.workspaceDir, 'Liée');
  (hub as any).db.data.conversations.push(lc);
  hub.setConversationKnowledgeBase(lc.id, id);
  const out3 = await hub.searchNotesForAgent(`live:${lc.id}`, 'zebracorn', undefined);
  check(out3.includes('Roblox.md') && out3.includes(id), 'discussion liée : chercher_notes interroge le coffre sans qu’on le nomme');
  const ctx = kb.contextFor('zebracorn mascotte');
  check(ctx.includes('Roblox') && ctx.includes('zebracorn') && !ctx.includes('vieille'), 'Ollama reçoit les passages utiles (mots-clés)');
  const idx = await hub.semanticIndex(id);
  check(idx.notes === 2 && !idx.error, `index par le sens : ${idx.notes} notes, sans erreur`);
  check(readdirSync(join(dataDir, 'semantic')).some((f) => f.startsWith(id)) && tree(vault) === vaultBefore, 'l’index est dans les données du hub, rien n’est écrit dans le coffre');
  const sem = await hub.semanticSearch('zebracorn mascotte', id);
  check(sem.length > 0 && sem.every((h) => !/vieille|gros|secret|cache|readme/.test(h.path)), `recherche par le sens (faux embeddings) : ${sem.map((h) => h.path).join(', ')}`);

  // ---------- Discussion liée : la note va ailleurs ----------
  console.log('\nNote de discussion d’une discussion liée');
  const rel = hub.vaults.writeConversationNote(lc, []);
  check(lc.knowledgeBaseId === id && lc.knowledgeNoteBase === 'hub' && existsSync(join(hub.vaultDir, ...rel.split('/'))), `lien gardé vers le coffre, note écrite dans la base du dossier de travail (${lc.knowledgeNoteBase}/${rel})`);
  check(tree(vault) === vaultBefore, 'toujours rien d’écrit dans le coffre (pas de Discussions/)');
  hub.vaults.flushNotes();

  // ---------- Synchro entre appareils ----------
  console.log('\nSynchronisation entre appareils (vault-sync)');
  check(hub.knowledgeSyncConflicts().every((x) => x.baseId !== id), 'le coffre lié n’entre pas dans les doublons de synchro');
  const plan = hub.planKnowledgeMove(join(tmp, 'ailleurs'));
  check(!JSON.stringify(plan).includes('Mon coffre') && !JSON.stringify(plan).includes(id), 'le coffre lié n’est pas dans un déplacement des bases');
  const cfg = join(tmp, 'obsidian', 'obsidian.json');
  mkdirSync(join(tmp, 'obsidian'), { recursive: true });
  writeFileSync(cfg, JSON.stringify({ vaults: {} }));
  hub.registerObsidianVaults(cfg);
  check(!readFileSync(cfg, 'utf8').includes('Mon coffre'), 'pas inscrit dans obsidian.json');
  check(readMarker(vault) === null && tree(vault) === vaultBefore, 'aucun marqueur de synchro dans le coffre');
  const saved = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  check(Array.isArray(saved.linkedVaults) && saved.linkedVaults[0]?.path === vault, 'le chemin est dans settings.json (local à l’appareil, hors des bases synchronisées)');

  // ---------- Autoriser l’écriture ----------
  console.log('\nÉcriture autorisée');
  hub.setLinkedVaultWritable(id, true);
  check(hub.knowledgeInfo(id).readOnly === false, 'lecture seule désactivée');
  hub.writeNote('Notes/Créée par le hub.md', '# Créée\nzebracorn bleu\n', id);
  check(existsSync(join(vault, 'Notes', 'Créée par le hub.md')), 'écriture dans le coffre autorisée');
  hub.deleteNote('Notes/Créée par le hub.md', id);
  check(!existsSync(join(vault, 'Notes', 'Créée par le hub.md')) && existsSync(join(vault, '.corbeille')), 'suppression = déplacement en corbeille (jamais définitive)');
  const rel2 = hub.vaults.writeConversationNote(lc, []);
  check(lc.knowledgeNoteBase === id && existsSync(join(vault, ...rel2.split('/'))), 'la note de discussion va maintenant dans le coffre');
  check(!existsSync(join(vault, '.hub-base.json')) && !existsSync(join(vault, 'Résultats')) && !existsSync(join(vault, 'Modèles')), 'même autorisé : ni marqueur, ni dossiers créés à l’ouverture');
  hub.setLinkedVaultWritable(id, false);
  check(throwsWith(() => hub.writeNote('Autre.md', 'x', id), 'lecture seule'), 'lecture seule rétablie');
  // On remet le coffre dans son état d’origine pour la suite (nos propres fichiers de test).
  rmSync(join(vault, '.corbeille'), { recursive: true, force: true });
  rmSync(join(vault, 'Notes'), { recursive: true, force: true });
  rmSync(join(vault, 'Discussions'), { recursive: true, force: true });
  lc.knowledgeNote = undefined;
  lc.knowledgeNoteBase = undefined;
  check(tree(vault) === vaultBefore, 'coffre revenu à l’état d’origine');

  // ---------- Coffre introuvable ----------
  console.log('\nCoffre introuvable');
  hub.shutdown();
  const moved = join(tmp, 'Mon coffre déplacé');
  renameSync(vault, moved);
  hub = new Hub(dataDir, appDir, { claudeLogsRoot: join(tmp, 'logs') });
  hub.settings.ollamaUrl = ollama.url;
  const info = hub.listKnowledgeBases().find((b) => b.id === id);
  check(!!info && info.linked === true && info.missing === true && info.noteCount === 0, 'au démarrage : marqué « introuvable », sans plantage');
  check(hub.listNotes(id).length === 0 && hub.searchNotes('zebracorn', id).length === 0, 'listes et recherche vides, sans erreur');
  check(throwsWith(() => hub.readNote('Accueil.md', id), 'introuvable'), 'lecture : message clair');
  check(throwsWith(() => hub.writeNote('x.md', 'x', id), 'introuvable') || throwsWith(() => hub.writeNote('x.md', 'x', id), 'lecture seule'), 'écriture refusée');
  check(!existsSync(vault), 'le hub n’a pas recréé le dossier');
  const out4 = await hub.searchNotesForAgent('', 'zebracorn', id);
  check(typeof out4 === 'string', 'chercher_notes ne plante pas');
  await hub.semanticIndex(id).catch(() => undefined);
  check(hub.knowledgeInfo(id).missing === true && !existsSync(vault), 'indexation d’un coffre absent : index gardé, rien créé');
  check(throwsWith(() => hub.relocateLinkedVault(id, hub.vaultDir), 'base du hub'), 'Localiser : refuse un dossier interdit');
  const re = hub.relocateLinkedVault(id, moved);
  check(re.id === id && re.name === 'Mes notes' && re.missing === false && re.noteCount === 2, 'Localiser : même coffre (id, nom, lecture seule) retrouvé');
  check(hub.settings.linkedVaults?.[0].readOnly === true && hub.settings.linkedVaults?.[0].path === moved, 'chemin mis à jour, lecture seule conservée');
  const lcAgain = (hub as any).db.data.conversations.find((x) => x.id === lc.id);
  check(lcAgain?.knowledgeBaseId === id, 'la discussion liée a gardé son lien pendant l’absence');
  check(throwsWith(() => hub.renameLinkedVault(id, 'Hub'), 'déjà') && hub.renameLinkedVault(id, 'Notes perso').name === 'Notes perso', 'renommer (nom unique)');

  // ---------- Retrait ----------
  console.log('\nRetrait');
  const movedBefore = tree(moved);
  const semDir = join(dataDir, 'semantic');
  mkdirSync(semDir, { recursive: true });
  const fake = join(semDir, `${id}-fake.json`);
  writeFileSync(fake, '{}');
  const idxFile = (hub as any).semantic.fileOf(id) as string;
  writeFileSync(idxFile, '{}');
  hub.removeLinkedVault(id);
  check(!hub.listKnowledgeBases().some((b) => b.id === id) && (hub.settings.linkedVaults ?? []).length === 0, 'le hub oublie le coffre (réglages)');
  check(!existsSync(idxFile), 'index par le sens supprimé (il était dans les données du hub)');
  check(tree(moved) === movedBefore && tree(outside) === outsideBefore, 'fichiers du coffre JAMAIS touchés (arborescence identique octet pour octet)');
  const back = (hub as any).db.data.conversations.find((x) => x.id === lc.id)!;
  check(!back.knowledgeBaseId || back.knowledgeBaseId !== id, 'la discussion liée n’est plus liée au coffre retiré');
  const now = hub.vaults.forConversation(back);
  check(now.id !== id && !now.kb.linked, `elle retombe sur la base par défaut (${now.id})`);
  check(throwsWith(() => hub.removeLinkedVault(id), 'introuvable'), 'retirer deux fois : message clair');
  check(throwsWith(() => hub.readNote('Accueil.md', id), 'introuvable') || hub.vaults.get(id) === hub.vaults.hub, 'ancien id : plus de coffre (repli sur la base Hub, sans erreur)');
  // Le coffre peut être ré-ajouté : nouvel id, mêmes fichiers.
  const again = hub.addLinkedVault(moved);
  check(again.id !== id && again.noteCount === 2 && again.name === 'Mon coffre déplacé', 'ré-ajout possible (nouvel id)');
  hub.removeLinkedVault(again.id);
  check(tree(moved) === movedBefore, 'toujours identique');
  hub.shutdown();
  ollama.server.close();
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* dossier temporaire laissé */
    }
    console.log(failures ? `\n${failures} échec(s)` : '\nTous les tests des coffres liés passent.');
    process.exit(failures ? 1 : 0);
  });
