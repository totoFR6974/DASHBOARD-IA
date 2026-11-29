// Auto-test des outils MCP « lister_modeles » et « lancer_workflow » : hors ligne (faux Ollama local, images simulées
// HUB_FAKE_IMAGE=1) ; aucun vrai modèle ni Claude n'est appelé. Lancé par `npm run selftest` et seul avec
// SELFTEST_ONLY=modeltools.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../shared/types';
import { Hub } from './hub';
import { MCP_SERVER_NAME, MODEL_TOOLS, DELEGATION_TOOLS, McpServer, type McpToolHost } from './mcp-server';
import { formatInventory, parseInventoryType, parseSize, parseWorkflowArgs, type ImageWorkflowInfo, type ModelsInventory, type WorkflowRequest } from './model-tools';

type Check = (ok: boolean, label: string) => void;

const WORKFLOWS: ImageWorkflowInfo[] = [
  { id: 'z-image-turbo', name: 'Z-Image Turbo', description: 'Modèle récent.', isDefault: true },
  { id: 'sdxl', name: 'SDXL base 1.0', description: 'Ancien modèle.', isDefault: false },
];

const INVENTORY: ModelsInventory = {
  ollama: {
    running: true,
    models: [
      { name: 'texte:1b', sizeBytes: 1.1e9, vision: false, embedding: false },
      { name: 'vue:2b', sizeBytes: 2.2e9, vision: true, embedding: false },
      { name: 'emb:1', sizeBytes: 0.3e9, vision: false, embedding: true },
    ],
  },
  images: {
    available: true,
    simulated: false,
    models: [
      { id: 'z-image-turbo', name: 'Z-Image Turbo', sizeBytes: 20.7e9, isDefault: true },
      { id: 'sdxl', name: 'SDXL base 1.0', sizeBytes: 6.9e9, isDefault: false },
    ],
    missing: [],
  },
  workflows: WORKFLOWS,
};

/** Validation et texte, sans serveur. */
function testPure(check: Check): void {
  console.log('\nOutils lister_modeles / lancer_workflow : validation et texte');
  check(
    ('type' in parseInventoryType(undefined) && (parseInventoryType(undefined) as any).type === 'tout') &&
      (parseInventoryType(' IMAGES ') as any).type === 'images' &&
      /Valeurs possibles/.test((parseInventoryType('zzz') as any).error ?? ''),
    'type : défaut « tout », casse tolérée, valeur inconnue refusée avec la liste',
  );
  const err = (args: unknown, list: ImageWorkflowInfo[] = WORKFLOWS): string => (parseWorkflowArgs(args, list) as any).error ?? '';
  check(/inconnu/.test(err({ workflow: 'nope', prompt: 'x' })) && /z-image-turbo, sdxl/.test(err({ workflow: 'nope', prompt: 'x' })), 'workflow inconnu → erreur avec les workflows disponibles');
  check(/obligatoire/.test(err({ prompt: 'x' })) && /Prompt vide/.test(err({ workflow: 'sdxl', prompt: '   ' })) && /Prompt vide/.test(err({ workflow: 'sdxl' })), 'workflow manquant / prompt vide → erreurs claires');
  check(/non pris en charge/.test(err({ workflow: 'sdxl', prompt: 'x', style: 'rouge' })) && /« style »/.test(err({ workflow: 'sdxl', prompt: 'x', style: 'rouge' })), 'paramètre inconnu refusé (jamais ignoré en silence)');
  check(/modele/.test(err({ workflow: 'sdxl', prompt: 'x', modele: 'z-image-turbo' })) && /fait partie du workflow/.test(err({ workflow: 'sdxl', prompt: 'x', modele: 'z-image-turbo' })), 'modele différent de celui du workflow → erreur explicite');
  check('request' in parseWorkflowArgs({ workflow: 'sdxl', prompt: 'x', modele: 'sdxl' }, WORKFLOWS), 'modele identique à celui du workflow : accepté');
  check(/ComfyUI/.test(err({ workflow: 'sdxl', prompt: 'x' }, [])), "aucun workflow utilisable → erreur qui l'explique");
  const ok = parseWorkflowArgs({ workflow: 'Z-Image Turbo', prompt: ' a red fox ', taille: '768x512', graine: '7', nombre: 2, fond_transparent: 'true' }, WORKFLOWS) as any;
  check(
    ok.request?.workflow === 'z-image-turbo' && ok.request.prompt === 'a red fox' && ok.request.width === 768 && ok.request.height === 512 && ok.request.seed === 7 && ok.request.count === 2 && ok.request.transparent === true,
    'paramètres valides : nom ou id, taille, graine, nombre, fond transparent (texte toléré)',
  );
  const sq = parseSize('800') as any;
  check(sq.width === 800 && sq.height === 800 && (parseSize('640×480') as any).width === 640, 'taille : un seul nombre = carré, « × » accepté');
  check(
    ['1000x1000', '100x100', '4096x4096', '2048x2048', 'grand', '512x', '1024x1024x3'].every((s) => 'error' in (parseSize(s) as any)),
    'taille : non multiple de 16, trop petite, trop grande, mal écrite → refusée',
  );
  check(/Graine invalide/.test(err({ workflow: 'sdxl', prompt: 'x', graine: -3 })) && /Graine invalide/.test(err({ workflow: 'sdxl', prompt: 'x', graine: 'abc' })), 'graine négative ou non numérique refusée');
  check(/Nombre d'images invalide/.test(err({ workflow: 'sdxl', prompt: 'x', nombre: 9 })) && /Nombre d'images invalide/.test(err({ workflow: 'sdxl', prompt: 'x', nombre: 0 })), "nombre d'images hors 1-4 refusé");
  check(/fond_transparent invalide/.test(err({ workflow: 'sdxl', prompt: 'x', fond_transparent: 'peut-être' })), 'fond_transparent invalide refusé');

  const all = formatInventory(INVENTORY, 'tout');
  check(/Modèles Ollama \(3\)/.test(all) && /- vue:2b — 2,2 Go, vision/.test(all) && /emb:1 — 300 Mo, embeddings/.test(all), 'texte ollama : nom, taille, vision, embeddings');
  check(/z-image-turbo — Z-Image Turbo, 20,7 Go \(par défaut de l’Illustrateur\)/.test(all) && /sdxl — SDXL base 1.0, 6,9 Go/.test(all), 'texte images : modèle par défaut signalé');
  check(/Workflows d'images \(2\)/.test(all) && /Paramètres : prompt/.test(all) && all.split('\n').length < 20, `texte workflows : paramètres attendus, court (${all.split('\n').length} lignes)`);
  const only = formatInventory(INVENTORY, 'ollama');
  check(!/Workflows/.test(only) && !/ComfyUI/.test(only), 'type=ollama : seulement Ollama');
  const empty = formatInventory({ ollama: { running: false, models: [] }, images: { available: false, simulated: false, models: [], missing: ['sdxl'] }, workflows: [] }, 'tout');
  check(/Ollama ne répond pas/.test(empty) && /aucun installé/.test(empty) && /aucun utilisable/.test(empty), 'inventaire vide : messages explicites (Ollama arrêté, ComfyUI absent)');
}

/** Serveur MCP avec un faux hub : schémas des deux outils, filtrage, erreurs, résultat. */
async function testMcpSchemas(check: Check): Promise<void> {
  const launched: { parent: string; request: WorkflowRequest }[] = [];
  let delegation = true;
  const host: McpToolHost = {
    listAgents: async () => [],
    delegate: async () => ({ text: 'non' }),
    searchNotes: async () => '',
    delegationEnabled: () => delegation,
    listModels: async () => INVENTORY,
    launchWorkflow: async (parent, request) => {
      launched.push({ parent, request });
      return { text: 'Image générée (faux) :\n- /tmp/a.png', images: ['/tmp/a.png', '/tmp/a-detoure.png'] };
    },
  };
  const server = new McpServer(host);
  await server.start();
  try {
    const token = server.issueToken('tache-modeles');
    let id = 0;
    const rpc = async (method: string, params?: object) => {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }),
      });
      return (await res.json()) as any;
    };
    const call = async (name: string, args: object) => (await rpc('tools/call', { name, arguments: args })).result as { isError: boolean; content: { text: string }[] };
    const tools = (await rpc('tools/list')).result.tools as any[];
    const lister = tools.find((t) => t.name === 'lister_modeles');
    const lancer = tools.find((t) => t.name === 'lancer_workflow');
    check(!!lister && lister.inputSchema.properties.type.enum.join() === 'ollama,images,workflows,tout' && !lister.inputSchema.required && lister.inputSchema.additionalProperties === false, 'schéma lister_modeles : type facultatif (ollama, images, workflows, tout)');
    check(
      !!lancer && lancer.inputSchema.required.join() === 'workflow,prompt' && ['modele', 'taille', 'graine', 'nombre', 'fond_transparent'].every((k) => !!lancer.inputSchema.properties[k]) && lancer.inputSchema.properties.fond_transparent.type === 'boolean',
      'schéma lancer_workflow : workflow et prompt obligatoires, modele / taille / graine / nombre / fond_transparent facultatifs',
    );
    check(MODEL_TOOLS[0] === `mcp__${MCP_SERVER_NAME}__lister_modeles` && DELEGATION_TOOLS.includes(`mcp__${MCP_SERVER_NAME}__lancer_workflow`), 'noms complets autorisés : lister_modeles (toujours) et lancer_workflow (avec la délégation)');
    const init = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } })).result;
    check(/lister_modeles/.test(init.instructions) && /lancer_workflow/.test(init.instructions), 'instructions du serveur MCP : les deux outils cités');

    const list = await call('lister_modeles', { type: 'ollama' });
    check(!list.isError && /texte:1b/.test(list.content[0].text) && !/Workflows/.test(list.content[0].text), 'lister_modeles type=ollama : texte filtré');
    const bad = await call('lister_modeles', { type: 'gpu' });
    check(bad.isError === true && /Valeurs possibles/.test(bad.content[0].text), 'lister_modeles : type inconnu → isError');

    const errors: [string, object, RegExp][] = [
      ['workflow inconnu', { workflow: 'inexistant', prompt: 'x' }, /Workflow inconnu/],
      ['prompt vide', { workflow: 'sdxl', prompt: '  ' }, /Prompt vide/],
      ['paramètre non pris en charge', { workflow: 'sdxl', prompt: 'x', loras: ['a'] }, /non pris en charge/],
      ['modele différent', { workflow: 'sdxl', prompt: 'x', modele: 'z-image-turbo' }, /modele/],
      ['taille invalide', { workflow: 'sdxl', prompt: 'x', taille: '1001x1001' }, /Taille refusée/],
    ];
    for (const [label, args, re] of errors) {
      const r = await call('lancer_workflow', args);
      check(r.isError === true && re.test(r.content[0].text), `lancer_workflow : ${label} → isError (${r.content[0].text.slice(0, 50)}…)`);
    }
    check(launched.length === 0, 'lancer_workflow : aucune génération lancée sur une demande invalide');

    const r = await call('lancer_workflow', { workflow: 'sdxl', prompt: 'a blue cube', taille: '1024x768', graine: 42, nombre: 2, fond_transparent: true });
    const sent = launched[0];
    check(
      !r.isError && sent?.parent === 'tache-modeles' && sent.request.workflow === 'sdxl' && sent.request.width === 1024 && sent.request.height === 768 && sent.request.seed === 42 && sent.request.count === 2 && sent.request.transparent === true,
      'lancer_workflow valide : demande transmise au hub (tâche appelante, taille, graine, nombre, fond transparent)',
    );
    check(/Images générées :\n- \/tmp\/a\.png\n- \/tmp\/a-detoure\.png \(détourée/.test(r.content[0].text), 'lancer_workflow : chemins absolus renvoyés, version détourée signalée');

    delegation = false;
    const tools2 = ((await rpc('tools/list')).result.tools as any[]).map((t) => t.name);
    check(tools2.includes('lister_modeles') && !tools2.includes('lancer_workflow') && !tools2.includes('demander_a'), 'délégation désactivée : lister_modeles (lecture seule) reste, lancer_workflow disparaît');
  } finally {
    server.close();
  }
}

/** Hub complet : faux Ollama + images simulées, outils appelés par MCP comme le fait Claude. */
async function testHubTools(check: Check): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'hub-ia-modeltools-'));
  const json = (res: ServerResponse, body: unknown) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const ollama = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const arg = body ? JSON.parse(body) : {};
      if (url.pathname === '/api/version') return json(res, { version: '0.0.0-test' });
      if (url.pathname === '/api/tags') {
        return json(res, {
          models: [
            { name: 'texte:1b', size: 1.1e9, digest: 'd1', modified_at: '2026-01-01T00:00:00Z' },
            { name: 'vue:2b', size: 2.2e9, digest: 'd2', modified_at: '2026-01-01T00:00:00Z' },
          ],
        });
      }
      if (url.pathname === '/api/show') return json(res, { capabilities: arg.model === 'vue:2b' ? ['completion', 'vision'] : ['completion'] });
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
  const previous = { image: process.env.HUB_FAKE_IMAGE, ms: process.env.HUB_FAKE_IMAGE_MS };
  process.env.HUB_FAKE_IMAGE = '1';
  process.env.HUB_FAKE_IMAGE_MS = '0';
  const hub = new Hub(join(root, 'data'), root);
  try {
    hub.settings.ollamaUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
    await hub.listProviders(true);

    // Inventaire (Hub.modelsInventory)
    const inv = await hub.modelsInventory();
    check(inv.ollama.running && inv.ollama.models.length === 2 && inv.ollama.models.find((m) => m.name === 'vue:2b')?.vision === true && inv.ollama.models[0].name === 'vue:2b', 'inventaire : modèles Ollama du faux serveur (taille décroissante, vision détectée)');
    check(inv.images.available && inv.images.simulated && inv.images.models[0].id === 'z-image-turbo' && inv.images.models[0].isDefault && inv.workflows.map((w) => w.id).join() === 'z-image-turbo,sdxl', 'inventaire : images simulées, modèle de l’Illustrateur par défaut, 2 workflows');
    const text = formatInventory(inv, 'tout');
    console.log(text.split('\n').map((l) => `      | ${l}`).join('\n'));
    check(!/C:\\Users|\/home\//.test(text), 'texte : aucun chemin personnel');

    // Même chemin que Claude : jeton MCP d'une tâche parente en cours.
    const h = hub as any;
    const parent: Task = { id: 'parent-modeles', conversationId: null, providerId: 'claude', agent: 'Test', title: 'Parent de test', prompt: 'test', status: 'running', createdAt: Date.now(), startedAt: Date.now(), output: '', activity: [] };
    h.addTask(parent);
    h.running.set(parent.id, new AbortController());
    const scope = await h.prepareDelegation(parent, hub.workspaceDir, { prompt: '', history: [], cwd: hub.workspaceDir, permission: 'default' });
    const server = JSON.parse(readFileSync(scope.configPath, 'utf8')).mcpServers.hub;
    let id = 0;
    const rpc = async (method: string, params?: object) => {
      const res = await fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...server.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) });
      return (await res.json()) as any;
    };
    const call = async (name: string, args: object) => (await rpc('tools/call', { name, arguments: args })).result as { isError: boolean; content: { text: string }[] };
    const names = ((await rpc('tools/list')).result.tools as any[]).map((t) => t.name).sort();
    check(JSON.stringify(names) === JSON.stringify(['analyser_video', 'chercher_notes', 'demander_a', 'lancer_workflow', 'lister_agents', 'lister_modeles']), `tools/list : ${names.join(', ')}`);

    const viaMcp = await call('lister_modeles', {});
    check(!viaMcp.isError && viaMcp.content[0].text === text, 'lister_modeles via MCP : même texte que l’inventaire du hub');
    const imgs = await call('lister_modeles', { type: 'images' });
    check(!imgs.isError && /z-image-turbo/.test(imgs.content[0].text) && !/Ollama/.test(imgs.content[0].text), 'lister_modeles type=images');

    const before = hub.listTasks().filter((t) => t.parentTaskId === parent.id).length;
    for (const [args, re] of [
      [{ workflow: 'pas-un-workflow', prompt: 'x' }, /Workflow inconnu/],
      [{ workflow: 'z-image-turbo', prompt: '' }, /Prompt vide/],
      [{ workflow: 'z-image-turbo', prompt: 'x', couleur: 'bleu' }, /non pris en charge/],
    ] as [object, RegExp][]) {
      const r = await call('lancer_workflow', args);
      check(r.isError === true && re.test(r.content[0].text), `hub : lancer_workflow ${JSON.stringify(args).slice(0, 60)} → ${r.content[0].text.slice(0, 40)}…`);
    }
    check(hub.listTasks().filter((t) => t.parentTaskId === parent.id).length === before, 'hub : aucune sous-tâche créée par les demandes invalides');

    const r = await call('lancer_workflow', { workflow: 'sdxl', prompt: 'a small red fox, flat colors', taille: '768x512', graine: 7, nombre: 2 });
    const child = hub.listTasks().find((t) => t.parentTaskId === parent.id && t.providerId === 'comfyui');
    const paths = (r.content[0].text.match(/^- (.+\.png)$/gm) ?? []).map((l) => l.slice(2));
    check(!r.isError && !!child && child.status === 'done' && child.model === 'sdxl' && child.agent === 'Illustrateur', `lancer_workflow : sous-tâche de l’Illustrateur terminée (modèle ${child?.model})`);
    check(paths.length >= 2 && paths.every((p) => existsSync(p) && /^([A-Za-z]:[\\/]|\/)/.test(p)), `lancer_workflow : ${paths.length} chemin(s) absolu(s) vers des fichiers existants`);
    check(/Réglages : 768x512, graine 7, 2 image\(s\)/.test(r.content[0].text), 'lancer_workflow : réglages demandés rappelés dans le résultat');
    check(child?.images?.length === 2, `lancer_workflow : les 2 images sont attachées à la tâche (${child?.images?.length})`);

    const plain = await call('lancer_workflow', { workflow: 'z-image-turbo', prompt: 'a lighthouse at dawn' });
    check(!plain.isError && /Réglages : 1024x1024(\n|$)/.test(plain.content[0].text), 'lancer_workflow : paramètres facultatifs absents → image unique');

    // Délégation désactivée dans les réglages : lancer_workflow refusé.
    hub.settings.delegationEnabled = false;
    const denied = await call('lancer_workflow', { workflow: 'sdxl', prompt: 'x' });
    check(denied.isError === true && /désactivée/.test(denied.content[0].text), 'délégation désactivée → lancer_workflow refusé');
    hub.settings.delegationEnabled = true;

    h.running.delete(parent.id);
    h.endDelegation(parent.id);
    parent.status = 'done';
    parent.finishedAt = Date.now();
    parent.usage = { durationMs: 0 };
  } finally {
    process.env.HUB_FAKE_IMAGE = previous.image;
    process.env.HUB_FAKE_IMAGE_MS = previous.ms;
    if (previous.image === undefined) delete process.env.HUB_FAKE_IMAGE;
    if (previous.ms === undefined) delete process.env.HUB_FAKE_IMAGE_MS;
    hub.shutdown({ stopClaude: true });
    ollama.close();
    ollama.closeAllConnections?.();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function testModelTools(check: Check): Promise<void> {
  testPure(check);
  await testMcpSchemas(check);
  console.log('\nOutils lister_modeles / lancer_workflow : hub complet (faux Ollama, images simulées)');
  await testHubTools(check);
}
