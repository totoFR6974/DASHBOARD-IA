// Test visuel `--smoke=fakeclaude` : tous les parcours qui passent par Claude, SANS le vrai Claude ni quota.
// Le hub lance le faux CLI scripts/fake-claude/fake-claude.mjs (HUB_CLAUDE_BIN, pris en compte hors appli packagée
// seulement) ; chaque scénario se joue dans une vraie discussion du hub, vérifiée dans l'interface ET dans la base.
// Lancement conseillé : node scripts/fake-claude/smoke.mjs (prépare les variables, voir ce fichier).
//   HUB_FAKE_IMAGE=1 : Illustrateur simulé (sinon ComfyUI Z-Image réel s'il est installé et libre, repli simulé sinon).
//   HUB_CUTOUT_CACHE : dossier du modèle BiRefNet (détourage réel, WebGPU), comme --smoke=cutout.
//   HUB_CLAUDE_LOGS_ROOT : faux journaux Claude Code (continuer / copier une session) au lieu de ~/.claude/projects.
import { nativeImage, type BrowserWindow } from 'electron';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fakeIllustration } from './fake-image';
import { dialogHook } from './smoke-ui';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SIGNATURE = '[faux-claude]';

type Js = (code: string) => Promise<any>;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Proportion de pixels transparents / opaques d'un PNG (décodé par Chromium). */
function alphaStats(path: string): { transparent: number; opaque: number; width: number } {
  const img = nativeImage.createFromPath(path);
  const { width, height } = img.getSize();
  const bmp = img.toBitmap();
  let t = 0;
  let o = 0;
  for (let i = 0; i < width * height; i++) {
    const a = bmp[i * 4 + 3];
    if (a < 16) t++;
    else if (a > 239) o++;
  }
  const n = width * height || 1;
  return { transparent: +(t / n).toFixed(3), opaque: +(o / n).toFixed(3), width };
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

export async function smokeFakeClaude(win: BrowserWindow, outDir: string, shot: (name: string) => Promise<void>, js: Js): Promise<void> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: unknown = '') => {
    const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
    checks.push({ name, ok, detail: d.slice(0, 600) });
    console.log(`FAKECLAUDE ${ok ? 'OK    ' : 'ÉCHEC '} ${name}${d ? ` — ${d.slice(0, 600)}` : ''}`);
  };

  // ---------- 0. Garde-fous : jamais le vrai Claude ----------
  const bin = process.env.HUB_CLAUDE_BIN ?? '';
  if (!/fake-claude/i.test(bin)) throw new Error('HUB_CLAUDE_BIN doit pointer vers scripts/fake-claude/fake-claude.mjs (sinon le VRAI Claude serait appelé). Lance : node scripts/fake-claude/smoke.mjs');
  const logFile = join(outDir, 'fake-claude.jsonl');
  const stateDir = join(outDir, 'fake-claude-state');
  process.env.HUB_FAKE_CLAUDE_LOG = logFile;
  process.env.HUB_FAKE_CLAUDE_STATE = stateDir;
  delete process.env.HUB_FAKE_CLAUDE_SCENARIO;
  delete process.env.HUB_FAKE_CLAUDE_AUTH;
  const readLog = (): any[] => {
    try {
      return readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const providers = async () => (await js('window.hub.listProviders(true)')) as any[];
  let provs = await providers();
  const claudeInfo = provs.find((p) => p.id === 'claude');
  check('faux Claude détecté (signature de --version)', /Faux Claude/.test(claudeInfo?.detail ?? ''), claudeInfo?.detail);
  if (!/Faux Claude/.test(claudeInfo?.detail ?? '')) throw new Error(`Le binaire Claude n'est pas le faux (${claudeInfo?.detail}) : arrêt pour ne pas consommer de quota.`);
  check('faux Claude connecté (auth status --json)', claudeInfo?.available === true && /abonnement faux/.test(claudeInfo.detail), claudeInfo?.detail);

  // ---------- Aides ----------
  const workspace = join(outDir, 'workspace');
  const newConv = async (title: string, extra: Record<string, unknown> = {}): Promise<any> =>
    js(`(async () => {
      const c = await window.hub.createConversation({ participants: [{ providerId: 'claude' }], ...${JSON.stringify(extra)} });
      return window.hub.updateConversation(c.id, { title: ${JSON.stringify(title)} });
    })()`);
  const select = async (title: string) =>
    js(`(async () => {
      document.querySelector('.tabs button[data-view="chat"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const item = [...document.querySelectorAll('#conv-list .conv-item')].find((e) => e.querySelector('.conv-title')?.textContent === ${JSON.stringify(title)});
      item?.click();
      await new Promise((r) => setTimeout(r, 500));
      return !!item;
    })()`);
  const send = async (convId: string, text: string, files: string[] = []): Promise<string[]> =>
    js(`window.hub.sendMessage(${JSON.stringify(convId)}, ${JSON.stringify(text)}, ${JSON.stringify(files)}).then((ts) => ts.map((t) => t.id))`);
  const tasks = async (): Promise<any[]> => js('window.hub.listTasks()');
  const conv = async (id: string): Promise<any> => js(`window.hub.listConversations().then((cs) => cs.find((c) => c.id === ${JSON.stringify(id)}))`);
  const waitDone = async (ids: string[], timeoutS = 120): Promise<any[]> => {
    for (let i = 0; i < timeoutS * 2; i++) {
      const all = (await tasks()).filter((t) => ids.includes(t.id));
      if (all.length === ids.length && all.every((t) => t.status !== 'running' && t.status !== 'queued')) {
        await wait(400); // message de la discussion ajouté juste après l'événement final
        return (await tasks()).filter((t) => ids.includes(t.id));
      }
      await wait(500);
    }
    return (await tasks()).filter((t) => ids.includes(t.id));
  };
  /** Dernier tour affiché : bulles, erreurs, vignettes, puces de délégation. */
  const lastTurn = async (title: string) => {
    await select(title);
    await wait(400);
    return js(`(() => {
      const turn = [...document.querySelectorAll('#messages .turn')].pop();
      const replies = turn ? [...turn.querySelectorAll('.msg.assistant')] : [];
      return {
        replies: replies.length,
        text: replies.map((r) => r.querySelector('.msg-body')?.textContent ?? '').join(' | ').slice(0, 800),
        error: replies.some((r) => r.classList.contains('error')),
        thumbs: turn ? turn.querySelectorAll('.msg.assistant .thumb').length : 0,
        transparentThumbs: turn ? turn.querySelectorAll('.msg.assistant .thumb.transparent').length : 0,
        chips: turn ? [...turn.querySelectorAll('.deleg-chip')].map((c) => c.textContent.trim()) : [],
        userThumbs: turn ? turn.querySelectorAll('.msg.user .thumb').length : 0,
        userChips: turn ? turn.querySelectorAll('.msg.user .att-chip, .msg.user [class*="attach"]').length : 0,
        activity: turn ? [...turn.querySelectorAll('.msg.assistant .activity, .msg.assistant [class*="activity"]')].map((a) => a.textContent.trim()).join(' | ').slice(0, 400) : '',
      };
    })()`);
  };
  const logFor = (sessionOut?: string) => readLog().filter((e) => e.event === 'start' && (!sessionOut || e.sessionOut === sessionOut));
  const lastStart = () => readLog().filter((e) => e.event === 'start').pop();

  // ---------- A. Réponse simple (vrai composer de l'interface) + limites + coût ----------
  let simpleConvId = '';
  {
    const c = await newConv('FC · simple');
    simpleConvId = c.id;
    await select('FC · simple');
    await js(`(async () => {
      document.getElementById('prompt').value = '[fake:simple] Bonjour faux Claude';
      document.getElementById('composer').requestSubmit();
    })()`);
    let t: any;
    for (let i = 0; i < 60 && !t; i++) {
      await wait(300);
      t = (await tasks()).find((x) => x.conversationId === c.id);
    }
    const [done] = await waitDone([t?.id ?? 'x']);
    const start = lastStart();
    check('A simple : tâche terminée avec la réponse du faux Claude', done?.status === 'done' && done.output.includes(SIGNATURE), { status: done?.status, error: done?.error, output: done?.output?.slice(0, 160) });
    // Coût du TOUR (tokens × tarif), pas total_cost_usd (0.0123 = cumul de la session du faux Claude).
    check('A simple : usage et coût du tour relevés', (done?.usage?.costUsd ?? 0) > 0 && done.usage.costUsd < 0.0123 && done.usage.inputTokens > 0 && done.usage.outputTokens > 0 && done.usage.cacheTokens === 1200, done?.usage);
    check('A simple : activité « Session démarrée » avec le serveur MCP du hub connecté', done?.activity?.some((a: any) => /Session démarrée \(modèle claude-faux-1 · MCP hub:connected\)/.test(a.text)), done?.activity?.map((a: any) => a.text));
    const a = start?.args ?? {};
    check(
      'A simple : arguments passés au CLI (stream-json, partiels, permission, MCP, outils autorisés, consigne système, délai MCP)',
      a.print && a.verbose && a.partial && a['permission-mode'] && a.mcpConfig?.length === 1 && a.allowedTools?.includes('mcp__hub__demander_a') && a.allowedTools?.includes('mcp__hub__chercher_notes') && !!a['append-system-prompt'] && start.mcpToolTimeout === String(15 * 60 * 1000),
      { ...a, 'append-system-prompt': a['append-system-prompt'] ? `${String(a['append-system-prompt']).length} car.` : null, mcpToolTimeout: start?.mcpToolTimeout },
    );
    check('A simple : session persistante (--input-format stream-json), config MCP propre à la discussion gardée tant que la session est ouverte', !!start?.live && a['input-format'] === 'stream-json' && /live-/.test(a.mcpConfig?.[0] ?? '') && existsSync(a.mcpConfig[0]), { live: start?.live, input: a['input-format'], mcp: a.mcpConfig?.[0] });
    const cv = await conv(c.id);
    check('A simple : session Claude mémorisée dans la discussion', !!start?.sessionOut && cv?.providerSessions?.claude === start.sessionOut, { stored: cv?.providerSessions, fake: start?.sessionOut });
    const ui = await lastTurn('FC · simple');
    check('A simple : bulle affichée (texte du faux Claude, sans erreur)', ui.replies === 1 && ui.text.includes(SIGNATURE) && !ui.error, ui);
    const limits = await js('window.hub.getLimits()');
    const w = limits?.providers?.claude?.windows ?? [];
    check('A limites : fenêtres 5 h et semaine enregistrées (42 % / 87,3 %)', w.length === 2 && w[0].id === 'five_hour' && w[0].usedPct === 42 && w[1].id === 'seven_day' && w[1].usedPct === 87.3 && w[0].resetsAt > Date.now(), w);
    const pill = await js(`(async () => {
      const btn = document.getElementById('usage-btn');
      btn.click();
      await new Promise((r) => setTimeout(r, 900));
      const r = { pill: btn.textContent.trim(), windows: [...document.querySelectorAll('.lim-window')].map((x) => x.textContent.trim()) };
      return r;
    })()`);
    check('A limites : affichées dans le menu des tokens', pill.windows.length >= 2 && pill.windows.some((x: string) => /42 % utilisé/.test(x)) && pill.windows.some((x: string) => /87 % utilisé/.test(x)), pill);
    win.show();
    await wait(300);
    await shot('fc-01-limites');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await js(`document.getElementById('usage-btn').classList.contains('open') && document.getElementById('usage-btn').click()`);
    await wait(300);
    await shot('fc-02-simple');

    // A2. Limites au format ancien (rateLimitType + utilization).
    const [t2] = await waitDone(await send(c.id, '[fake:limits-legacy] encore'));
    const w2 = (await js('window.hub.getLimits()'))?.providers?.claude?.windows ?? [];
    check('A2 limites (ancien format rateLimitType)', t2?.status === 'done' && w2.length === 1 && w2[0].id === 'five_hour' && w2[0].usedPct === 50, { status: t2?.status, w2 });
    // A3. Bouton « Actualiser » des limites : petite requête haiku sans outil.
    const w3 = (await js(`window.hub.refreshLimits('claude')`))?.providers?.claude?.windows ?? [];
    const r3 = lastStart();
    check('A3 actualiser les limites : requête haiku sans MCP, fenêtres relevées', w3.length === 2 && r3?.args?.model === 'haiku' && !r3?.args?.mcpConfig?.length, { windows: w3.length, model: r3?.args?.model, mcp: r3?.args?.mcpConfig });
    // A4. Relevé périmé (99 % sur 5 h, réinitialisation passée, aucune nouvelle réponse) : la jauge repart à 0 %.
    win.webContents.send('hub:event', {
      type: 'limits',
      limits: { providers: { claude: { providerId: 'claude', capturedAt: Date.now() - 6 * 3600e3, windows: [
        { id: 'five_hour', label: '5 h', usedPct: 99, resetsAt: Date.now() - 60e3, status: 'allowed_warning' },
        { id: 'seven_day', label: 'Semaine', usedPct: 40, resetsAt: Date.now() + 86400e3, status: 'allowed' },
      ] } } },
    });
    await wait(300);
    const stale = await js(`(() => { const b = document.getElementById('usage-btn'); return { pill: b.textContent.trim(), title: b.title }; })()`);
    check('A4 quota réinitialisé depuis le dernier relevé : jauge 5 h à 0 % (plus 99 %), semaine inchangée', /5 h\s*0 %/.test(stale.pill) && /7 j\s*40 %/.test(stale.pill) && !/99 %/.test(stale.pill) && /réinitialisée/.test(stale.title), stale);

    // ---------- E. --resume (même session) ----------
    const before = (await conv(c.id))?.providerSessions?.claude;
    const [t3] = await waitDone(await send(c.id, '[fake:session] suite'));
    const s3 = lastStart();
    // Session persistante : le message va dans le process déjà ouvert (ou, s'il a été rouvert, avec --resume).
    const prevStart = readLog().filter((e) => e.event === 'start' && e.sessionOut === before && e !== s3 && e.at <= (s3?.at ?? 0)).pop();
    check(
      'E session persistante : même session, sans relancer Claude (même process, ou rouvert avec --resume)',
      t3?.status === 'done' && s3?.sessionOut === before && !!s3?.live && (s3?.pid === prevStart?.pid || s3?.args?.resume === before) && (await conv(c.id))?.providerSessions?.claude === before,
      { before, pid: s3?.pid, prevPid: prevStart?.pid, resume: s3?.args?.resume, out: s3?.sessionOut, output: t3?.output?.slice(0, 200) },
    );
    check('E resume : prompt sans répétition de l’historique (Claude garde sa session)', /^\[fake:session\] suite$/.test(String(s3?.promptTail ?? '').trim()), s3?.promptTail);
  }

  // ---------- E2. Copie indépendante d'une session Claude Code (--fork-session) + session perdue ----------
  const logsRoot = process.env.HUB_CLAUDE_LOGS_ROOT;
  if (!logsRoot) {
    check('E2 fork : HUB_CLAUDE_LOGS_ROOT absent (lance via scripts/fake-claude/smoke.mjs)', false, 'non couvert');
  } else {
    const project = join(logsRoot, 'C--faux-projet');
    mkdirSync(project, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const writeSession = (id: string, title: string) => {
      const ts = new Date().toISOString();
      const lines = [
        { type: 'user', timestamp: ts, cwd: workspace, sessionId: id, message: { role: 'user', content: title } },
        { type: 'assistant', timestamp: ts, cwd: workspace, sessionId: id, message: { id: `m-${id}`, model: 'claude-faux-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } } },
      ];
      writeFileSync(join(project, `${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    };
    const known = randomUUID();
    const lost = randomUUID();
    writeSession(known, 'Session existante du faux Claude');
    writeSession(lost, 'Session supprimée par Claude Code');
    // Le faux Claude ne connaît que « known » : « lost » imite une session nettoyée par Claude Code.
    const prev = existsSync(join(stateDir, 'sessions.json')) ? JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')) : [];
    writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify([...prev, known]), 'utf8');

    const forked = await js(`window.hub.continueClaudeSession(${JSON.stringify(known)}, 'fork')`);
    const [f1] = await waitDone(await send(forked.id, '[fake:session] première question dans la copie'));
    const e1 = lastStart();
    const cf = await conv(forked.id);
    check(
      'E2 fork : 1er envoi = --resume <originale> --fork-session, nouvelle session mémorisée',
      f1?.status === 'done' && e1?.args?.resume === known && e1?.args?.fork === true && cf?.providerSessions?.claude === e1?.sessionOut && e1?.sessionOut !== known && !cf?.claudeForkPending,
      { status: f1?.status, error: f1?.error, args: { resume: e1?.args?.resume, fork: e1?.args?.fork }, stored: cf?.providerSessions, pending: cf?.claudeForkPending },
    );
    check(
      'E2 fork : historique de la session affiché dans la discussion, mais pas renvoyé à Claude (il l’a déjà)',
      !!cf?.messages?.some((m: any) => m.imported && m.role === 'user' && m.content === 'Session existante du faux Claude') &&
        /^\[fake:session\] première question dans la copie$/.test(String(e1?.promptTail ?? '').trim()),
      { messages: cf?.messages?.map((m: any) => `${m.role}${m.imported ? '*' : ''}`), prompt: e1?.promptTail },
    );
    const [f2] = await waitDone(await send(forked.id, '[fake:session] deuxième question'));
    const e2 = lastStart();
    check('E2 fork : envoi suivant dans la même session (la copie), même process', f2?.status === 'done' && e2?.sessionOut === e1?.sessionOut && e2?.pid === e1?.pid && (await conv(forked.id))?.providerSessions?.claude === e1?.sessionOut, { pid: e2?.pid, pid1: e1?.pid, out: e2?.sessionOut, out1: e1?.sessionOut });

    // Session perdue (supprimée par Claude Code) : le hub doit repartir sur une nouvelle session, pas rester bloqué.
    const resumed = await js(`window.hub.continueClaudeSession(${JSON.stringify(lost)}, 'resume')`);
    await select(resumed.title);
    const [l1] = await waitDone(await send(resumed.id, '[fake:session] question après nettoyage'));
    const cl = await conv(resumed.id);
    check(
      'E3 session perdue : réponse obtenue malgré la session introuvable (nouvel essai signalé)',
      l1?.status === 'done' && l1.output.includes(SIGNATURE) && l1.activity?.some((a: any) => /Session Claude Code introuvable/.test(a.text)),
      { status: l1?.status, error: l1?.error, activity: l1?.activity?.map((a: any) => a.text) },
    );
    check('E3 session perdue : nouvelle session mémorisée (plus de --resume vers la session morte)', !!cl?.providerSessions?.claude && cl.providerSessions.claude !== lost, cl?.providerSessions);
    const [l2] = await waitDone(await send(resumed.id, '[fake:session] et encore'));
    check('E3 session perdue : message suivant sans erreur', l2?.status === 'done', { status: l2?.status, error: l2?.error });

    // E4. Session perdue dans une discussion qui a déjà des échanges : le nouvel essai reprend toute la discussion.
    const sc = await conv(simpleConvId);
    const dead = sc?.providerSessions?.claude;
    // La session est ouverte dans le hub : on la ferme (comme un redémarrage), elle sera rouverte avec --resume.
    await js(`window.hub.closeClaudeSession(${JSON.stringify(simpleConvId)})`);
    await wait(800);
    const list = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')).filter((s: string) => s !== dead);
    writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify(list), 'utf8');
    const [l3] = await waitDone(await send(simpleConvId, '[fake:session] après la perte de session'));
    const retry = lastStart();
    check(
      'E4 session perdue avec historique : nouvel essai sans --resume, échanges précédents (réponses de Claude comprises) dans le prompt',
      l3?.status === 'done' && !retry?.args?.resume && /session précédente de cette discussion est introuvable/.test(retry?.prompt ?? '') && /Bonjour faux Claude/.test(retry?.prompt ?? '') && /Bonjour ! Réponse simulée/.test(retry?.prompt ?? ''),
      { status: l3?.status, error: l3?.error, resume: retry?.args?.resume, head: String(retry?.prompt ?? '').slice(0, 300) },
    );

    // E5. « Récupérer ici » par l'interface alors qu'un AUTRE dossier est choisi en haut : la discussion doit rester
    // visible dans la colonne de gauche (avant : ouverte mais absente de la liste), et l'onglet Claude Code la relie.
    const otherDir = join(stateDir, 'autre-dossier');
    mkdirSync(otherDir, { recursive: true });
    const other = await js(`window.hub.addFolder(${JSON.stringify(otherDir)})`);
    await js(`window.hub.setActiveFolder(${JSON.stringify(other.id)})`);
    const viaUi = randomUUID();
    writeSession(viaUi, 'Session récupérée par l’interface');
    writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify([...JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')), viaUi]), 'utf8');
    const ui = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const title = 'Session récupérée par l’interface';
      document.querySelector('[data-view="claude"]').click();
      document.getElementById('cc-refresh')?.click();
      let item;
      for (let i = 0; i < 80 && !item; i++) { await sleep(250); item = [...document.querySelectorAll('#cc-list .cc-item')].find((e) => e.textContent.includes(title)); }
      if (!item) return { error: 'session absente de l’onglet Claude Code' };
      item.click();
      let btn;
      for (let i = 0; i < 40 && !btn; i++) { await sleep(250); btn = [...document.querySelectorAll('#cc-main .cc-head button')].find((b) => b.textContent.includes('Copie indépendante')); }
      if (!btn) return { error: 'bouton Copie indépendante absent' };
      btn.click();
      let listed = false;
      for (let i = 0; i < 40 && !listed; i++) { await sleep(250); listed = [...document.querySelectorAll('#conv-list .conv-title')].some((e) => e.textContent === '⑂ ' + title); }
      const imported = [...document.querySelectorAll('#messages .msg.user')].some((e) => e.textContent.includes(title));
      const folder = document.getElementById('folder-btn')?.textContent;
      // Retour dans l'onglet Claude Code : la session est reliée à sa discussion.
      document.querySelector('[data-view="claude"]').click();
      [...document.querySelectorAll('#cc-list .cc-item')].find((e) => e.textContent.includes(title))?.click();
      await sleep(800);
      const tag = [...document.querySelectorAll('#cc-list .cc-item')].find((e) => e.textContent.includes(title))?.textContent.includes('dans le hub');
      const openBtn = [...document.querySelectorAll('#cc-main .cc-head button')].find((b) => b.textContent.includes('Ouvrir la discussion'));
      openBtn?.click();
      await sleep(400);
      const reopened = document.querySelector('#view-chat.active') !== null && document.querySelector('#conv-list .conv-item.active .conv-title')?.textContent === '⑂ ' + title;
      return { listed, imported, folder, tag, openBtn: !!openBtn, reopened };
    })()`);
    check('E5 récupérer ici : discussion visible dans la liste malgré un autre dossier choisi, historique affiché', ui?.listed === true && ui?.imported === true && !/autre-dossier/.test(ui?.folder ?? ''), ui);
    check('E5 onglet Claude Code : « 💬 dans le hub » + « Ouvrir la discussion » rouvre la même discussion', ui?.tag === true && ui?.openBtn === true && ui?.reopened === true, ui);
    await js(`window.hub.setActiveFolder('')`);
  }

  // ---------- Q. File d'attente des messages + panneau « Agents en cours » ----------
  {
    const qc = await newConv('FC · file d’attente');
    const convTasks = async () => (await tasks()).filter((t) => t.conversationId === qc.id);
    // Q1. Message écrit pendant une réponse : mis en attente, puis envoyé tout seul à la fin.
    const first = await send(qc.id, '[fake:simple] premier message');
    const queued = await send(qc.id, 'deuxième message, écrit pendant la réponse');
    const q1 = await conv(qc.id);
    check('Q1 file : message envoyé pendant une réponse = mis en attente', first.length === 1 && queued.length === 0 && q1?.queue?.length === 1, { first, queued, queue: q1?.queue });
    await waitDone(first);
    let all: any[] = [];
    for (let i = 0; i < 60; i++) {
      all = await convTasks();
      if (all.length >= 2 && all.every((t) => t.status !== 'running' && t.status !== 'queued')) break;
      await wait(500);
    }
    await wait(400);
    const q1b = await conv(qc.id);
    check(
      'Q1 file : envoyé automatiquement à la fin de la réponse, file vide',
      all.length === 2 && all.every((t) => t.status === 'done') && !q1b?.queue?.length && q1b?.messages?.some((m: any) => m.role === 'user' && m.content === 'deuxième message, écrit pendant la réponse'),
      { tasks: all.map((t) => `${t.title}:${t.status}`), queue: q1b?.queue },
    );

    // Q2. Longue réponse : bouton « Mettre en attente », panneau des agents, puis « Envoyer maintenant » par l'interface.
    const long = await send(qc.id, '[fake:long] réponse très longue');
    await send(qc.id, '[fake:simple] urgent');
    await select('FC · file d’attente');
    const ui = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      await sleep(600);
      const sendLabel = document.getElementById('send-btn')?.getAttribute('aria-label'); // flèche du champ : libellé accessible
      const strip = document.getElementById('queue-strip');
      const stripShown = !strip.classList.contains('hidden') && strip.textContent.includes('urgent');
      const pill = document.getElementById('agents-btn');
      const pillShown = !pill.classList.contains('hidden') && /en cours/.test(pill.textContent);
      pill.click();
      await sleep(300);
      const rows = document.querySelectorAll('#agents-menu .agents-row').length;
      const rowText = document.querySelector('#agents-menu .agents-row')?.textContent ?? '';
      return { sendLabel, stripShown, pillShown, rows, rowText: rowText.slice(0, 160) };
    })()`);
    await shot('fc-q-agents-en-cours');
    await js(`document.getElementById('agents-btn').click()`);
    await wait(300);
    await shot('fc-q-file-attente');
    // Q3. Pendant la longue réponse : activité en UNE ligne (dépliable), et défilement qui ne force pas le bas.
    const sc = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = document.getElementById('messages');
      const atBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      // Ajoute de la hauteur pour pouvoir défiler même si la discussion est courte.
      const live = [...document.querySelectorAll('#messages .msg.assistant')].pop();
      const heads = live?.querySelectorAll('.act-head').length ?? 0;
      const listBefore = live?.querySelectorAll('.act-list').length ?? 0;
      live?.querySelector('.act-head')?.click();
      await sleep(200);
      const live2 = [...document.querySelectorAll('#messages .msg.assistant')].pop();
      const listAfter = live2?.querySelectorAll('.act-list .act').length ?? 0;
      // En bas au départ : on doit y rester pendant que la réponse s'écrit.
      box.scrollTop = box.scrollHeight;
      await sleep(1500);
      const followed = atBottom();
      // Remonte en haut : on ne doit PAS être redescendu malgré les nouveaux mots.
      box.scrollTop = 0;
      await sleep(1500);
      const stayedUp = box.scrollTop < 40;
      // Redescend : le suivi reprend.
      box.scrollTop = box.scrollHeight;
      await sleep(1500);
      const followedAgain = atBottom();
      return { heads, listBefore, listAfter, followed, stayedUp, followedAgain, scrollable: box.scrollHeight > box.clientHeight };
    })()`);
    check('Q3 activité : une seule ligne par réponse, la liste se déplie au clic', sc?.heads === 1 && sc?.listBefore === 0 && sc?.listAfter >= 1, sc);
    // Beaucoup d'actions (agent qui enchaîne les commandes) : la liste dépliée ne doit pas écraser ses lignes à 0 px.
    const many = await js(`(() => {
      const box = document.createElement('div');
      box.className = 'activity open';
      const list = document.createElement('div');
      list.className = 'act-list';
      for (let i = 0; i < 120; i++) {
        const row = document.createElement('div');
        row.className = 'act tool';
        const span = document.createElement('span');
        span.className = 'act-text';
        span.textContent = 'Bash · commande numéro ' + i;
        row.append(span);
        list.append(row);
      }
      box.append(list);
      document.querySelector('#messages .msg.assistant .msg-body, #messages .msg.assistant')?.append(box);
      const hs = [...list.children].map((r) => r.getBoundingClientRect().height);
      const res = { rows: hs.length, minH: Math.min(...hs), scrolls: list.scrollHeight > list.clientHeight, boxH: Math.round(list.getBoundingClientRect().height) };
      box.remove();
      return res;
    })()`);
    check('Q3 activité : 120 actions dépliées restent lisibles (lignes non écrasées, liste qui défile)', many?.rows === 120 && many?.minH >= 12 && many?.scrolls === true, many);
    check('Q3 défilement : suit la réponse en bas, ne redescend pas si on a remonté, reprend en revenant en bas', sc?.scrollable === true && sc?.followed === true && sc?.stayedUp === true && sc?.followedAgain === true, sc);
    await js(`[...document.querySelectorAll('#queue-strip button')].find((b) => b.textContent.includes('Envoyer maintenant'))?.click()`);
    check('Q2 interface : « Mettre en attente » pendant la réponse, file affichée au-dessus de la saisie', ui?.sendLabel === 'Mettre en attente' && ui?.stripShown === true, ui);
    check('Q2 agents en cours : pastille dans la barre du haut, panneau qui liste l’agent et sa discussion', ui?.pillShown === true && ui?.rows >= 1 && /FC · file d’attente/.test(ui?.rowText ?? ''), ui);
    // Session Claude : le message est glissé dans la réponse en cours (comme dans le terminal), rien n'est annulé.
    await wait(800);
    const q2a = await conv(qc.id);
    const longNow = (await convTasks()).find((t) => t.id === long[0]);
    const injUi = await js(`[...document.querySelectorAll('#messages .msg.user .msg-note')].some((n) => /Envoyé pendant la réponse/.test(n.textContent))`);
    check(
      'Q2 « Envoyer maintenant » : message glissé dans la réponse en cours de Claude (rien d’annulé), file vide, mention dans la bulle',
      longNow?.status === 'running' && !q2a?.queue?.length && !!q2a?.messages?.some((m: any) => m.injected && m.turnId === longNow?.turnId && /urgent/.test(m.content)) && injUi === true,
      { long: longNow?.status, queue: q2a?.queue, injUi },
    );
    await shot('fc-q-message-glisse');
    // Puis Arrêter : le tour est interrompu (même session, même process) ; le message glissé reçoit sa réponse à part.
    const longPid = logFor().filter((e) => e.scenario === 'long').pop()?.pid;
    await js(`window.hub.cancelTask(${JSON.stringify(long[0])})`);
    let after: any[] = [];
    for (let i = 0; i < 60; i++) {
      after = await convTasks();
      if (after.some((t) => /message envoyé pendant/.test(t.title)) && after.every((t) => t.status !== 'running' && t.status !== 'queued')) break;
      await wait(500);
    }
    await wait(400);
    const longTask = after.find((t) => t.id === long[0]);
    const urgent = after.find((t) => /message envoyé pendant/.test(t.title));
    const urgentStart = logFor().filter((e) => /urgent/.test(e.prompt ?? '')).pop();
    const q2 = await conv(qc.id);
    check(
      'Q2 Arrêter : longue réponse interrompue (même process), le message glissé reçoit sa réponse, file vide',
      longTask?.status === 'cancelled' && urgent?.status === 'done' && !q2?.queue?.length && !!longPid && urgentStart?.pid === longPid && readLog().some((e) => e.event === 'interrupt'),
      { long: longTask?.status, urgent: urgent?.status, queue: q2?.queue, pids: [longPid, urgentStart?.pid], tasks: after.map((t) => `${t.title}:${t.status}`) },
    );
    const pillAfter = await js(`document.getElementById('agents-btn').classList.contains('hidden')`);
    check('Q2 agents en cours : pastille masquée quand plus rien ne tourne', pillAfter === true || (await tasks()).some((t) => t.status === 'running'), pillAfter);
  }

  // ---------- M. « Envoyer maintenant » pendant une réponse à étapes : lu par Claude à l'étape suivante ----------
  {
    const title = 'FC · envoyer maintenant';
    const mc = await newConv(title);
    const first = await send(mc.id, '[fake:steps] étapes : 4');
    await wait(300);
    await send(mc.id, 'ajoute aussi POMME');
    await select(title);
    await wait(300);
    await js(`[...document.querySelectorAll('#queue-strip button')].find((b) => b.textContent.includes('Envoyer maintenant'))?.click()`);
    const [m1] = await waitDone(first, 30);
    await wait(300);
    const c = await conv(mc.id);
    const replies = (c?.messages ?? []).filter((m: any) => m.role === 'assistant');
    check(
      'M « Envoyer maintenant » : lu par Claude à l’étape suivante, une seule réponse qui en tient compte',
      m1?.status === 'done' && replies.length === 1 && /message reçu en cours de route : ajoute aussi POMME/.test(replies[0]?.content ?? '') && (c?.messages ?? []).filter((m: any) => m.role === 'user').length === 2 && !c?.queue?.length,
      { status: m1?.status, replies: replies.map((r: any) => r.content.slice(-90)) },
    );
    const order = await js(`[...document.querySelectorAll('#messages .msg')].map((m) => (m.classList.contains('user') ? 'U' : 'A')).join('')`);
    check('M affichage : les deux messages de l’utilisateur, puis la réponse', order === 'UUA', order);
    await shot('fc-m-envoyer-maintenant');
  }

  // ---------- CL. Liste des discussions : clic droit, Ctrl / Maj, épingler, glisser-déposer, archiver ----------
  {
    const ids: Record<string, string> = {};
    for (const n of ['A', 'B', 'C', 'D']) ids[n] = (await newConv(`CL · ${n}`)).id;
    await js(`document.querySelector('.tabs button[data-view="chat"]').click()`);
    await wait(400);
    const order = async () => (await js('window.hub.listConversations()')).filter((c: any) => /^CL · /.test(c.title) && !c.archived).map((c: any) => `${c.title.slice(5)}${c.pinned ? '*' : ''}`);
    const item = (n: string) => `document.querySelector('#conv-list .conv-item[data-id="${ids[n]}"]')`;
    const click = (n: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => js(`${item(n)}.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: ${!!mods.ctrlKey}, shiftKey: ${!!mods.shiftKey} }))`);
    const rightClick = (n: string) => js(`(() => { const el = ${item(n)}; const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 10 })); return [...document.querySelectorAll('.ctx-menu [data-ctx-action]')].map((b) => b.dataset.ctxAction); })()`);
    const ctx = (action: string) => js(`document.querySelector('.ctx-menu [data-ctx-action="${action}"]')?.click()`);
    const selected = () => js(`[...document.querySelectorAll('#conv-list .conv-item.selected')].map((e) => e.querySelector('.conv-title')?.textContent?.replace(/^CL · /, ''))`);
    const start = await order();

    // 1. Clic droit → Renommer (sur place, Entrée).
    const menu1 = await rightClick('B');
    await wait(400);
    await shot('fc-liste-clic-droit');
    await ctx('rename');
    await wait(200);
    const renamed = await js(`(async () => { const i = document.querySelector('#conv-list input.conv-rename'); if (!i) return false; i.value = 'CL · B renommée'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await new Promise((r) => setTimeout(r, 600)); return true; })()`);
    const titleB = (await conv(ids.B))?.title;
    check('CL clic droit : menu (renommer, épingler, archiver, dossier, supprimer) ; « Renommer » sur place', ['rename', 'pin', 'archive', 'folder', 'delete'].every((a) => menu1.includes(a)) && renamed && titleB === 'CL · B renommée', { menu1, titleB, start });

    // 2. Ctrl+clic : sélection multiple ; clic droit → « 2 discussions » → Épingler les 2.
    await click('A');
    await click('C', { ctrlKey: true });
    const sel2 = await selected();
    const menu2 = await rightClick('C');
    const head2 = await js(`document.querySelector('.ctx-menu .ctx-head')?.textContent ?? ''`);
    await ctx('pin');
    await wait(700);
    const afterPin = await order();
    const pinSection = await js(`!!document.querySelector('#conv-list .conv-section-title') && [...document.querySelectorAll('#conv-list .conv-item.pinned')].length`);
    await shot('fc-liste-epinglees');
    check('CL Ctrl+clic : 2 discussions sélectionnées, menu groupé, « Épingler les 2 » → section « Épinglées » en haut', sel2.length === 2 && /2 discussions/.test(head2) && menu2.includes('pin') && afterPin.slice(0, 2).every((x: string) => x.endsWith('*')) && pinSection === 2, { sel2, head2, afterPin, pinSection });

    // 3. Maj+clic : plage, comme dans l'Explorateur.
    const visible = await js(`[...document.querySelectorAll('#conv-list .conv-item')].map((e) => e.dataset.id)`);
    const unpinned = visible.filter((id: string) => id === ids.B || id === ids.D);
    await click(unpinned[0] === ids.B ? 'B' : 'D');
    await click(unpinned[0] === ids.B ? 'D' : 'B', { shiftKey: true });
    const range = await selected();
    const iB = visible.indexOf(ids.B);
    const iD = visible.indexOf(ids.D);
    check('CL Maj+clic : toute la plage entre les deux est sélectionnée', range.length === Math.abs(iB - iD) + 1 && range.length >= 2, { range, iB, iD });

    // 4. Glisser-déposer : D (non épinglée) déposée en haut des épinglées → épinglée, en 1re position.
    const firstPinned = afterPin[0].replace('*', '');
    await click('D');
    await js(`(() => {
      const src = ${item('D')};
      const tgt = ${item(firstPinned === 'A' ? 'A' : 'C')};
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const r = tgt.getBoundingClientRect();
      tgt.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 2 }));
      tgt.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 2 }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    })()`);
    await wait(700);
    const afterDrag = await order();
    // Et une épinglée glissée sur le titre « Discussions » → désépinglée.
    await js(`(() => {
      const src = ${item('C')};
      const tgt = [...document.querySelectorAll('#conv-list .conv-section-title')].find((e) => /Discussions/.test(e.textContent));
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tgt.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tgt.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    })()`);
    await wait(700);
    const afterUnpin = await order();
    check('CL glisser-déposer : déposée en haut des épinglées → épinglée en 1re position ; sur « Discussions » → désépinglée', afterDrag[0] === 'D*' && afterDrag.filter((x: string) => x.endsWith('*')).length === 3 && afterUnpin.includes('C') && !afterUnpin.includes('C*'), { afterDrag, afterUnpin });

    // 5. Archiver → hors de la liste, lien « Archivées (1) » ; vue des archives → Désarchiver.
    await rightClick('B');
    await ctx('archive');
    await wait(600);
    const goneB = await js(`!${item('B')}`);
    const link = await js(`document.querySelector('#conv-list .conv-archive-link')?.textContent ?? ''`);
    await js(`document.querySelector('#conv-list .conv-archive-link')?.click()`);
    await wait(300);
    const inArchive = await js(`!!${item('B')}`);
    await rightClick('B');
    await ctx('archive'); // « Désarchiver » dans la vue des archives
    await wait(600);
    await js(`[...document.querySelectorAll('#conv-list .conv-archive-head button')][0]?.click()`);
    await wait(300);
    const backB = await js(`!!${item('B')}`);
    check('CL archiver : retirée de la liste, « Archivées (N) », visible dans les archives, « Désarchiver » la remet', goneB && /Archivées \(\d+\)/.test(link) && inArchive && backB && !(await conv(ids.B))?.archived, { goneB, link, inArchive, backB });

    // 6. Clavier : F2 renomme, Suppr supprime la sélection (confirmation).
    await click('A');
    await click('D', { ctrlKey: true });
    await js(`${dialogHook(true)}; document.getElementById('conv-list').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))`);
    await wait(800);
    const leftAfterDelete = await order();
    const delDialogs = await js(`({ asked: window.__dlgLog, native: window.__native })`);
    await click('C', { ctrlKey: true });
    await js(`(async () => { const l = document.getElementById('conv-list'); l.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); })()`);
    await click('C');
    await click('C', { ctrlKey: true }); // C seule sélectionnée… puis retirée
    await click('C', { ctrlKey: true });
    await js(`document.getElementById('conv-list').dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))`);
    await wait(200);
    const f2 = await js(`!!document.querySelector('#conv-list input.conv-rename')`);
    await js(`document.querySelector('#conv-list input.conv-rename')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    check('CL clavier : Suppr supprime les discussions sélectionnées (après confirmation), F2 lance le renommage', !leftAfterDelete.some((x: string) => /^[AD]\*?$/.test(x)) && f2, { leftAfterDelete, f2 });
    check('CL clavier : la confirmation est une fenêtre du hub (« Supprimer ces 2 discussions ? »), aucune boîte du système', delDialogs?.asked?.length === 1 && /Supprimer ces 2 discussions/.test(delDialogs.asked[0]) && delDialogs?.native?.length === 0, delDialogs);
  }

  // ---------- P. Demandes d'autorisation de Claude (mode « Prudent ») : Autoriser / Toujours / Refuser ----------
  {
    const title = 'FC · autorisations';
    const pc = await newConv(title, { permission: 'default' });
    await select(title);
    const ask = async (answer: 'allow' | 'always' | 'deny', shotName?: string) => {
      const ids = await send(pc.id, '[fake:perm] écris le fichier');
      let card = false;
      for (let i = 0; i < 40 && !card; i++) {
        await wait(250);
        card = await js(`!!document.querySelector('#perm-strip:not(.hidden) .perm-card [data-perm-answer="${answer}"]')`);
      }
      const view = await js(`(() => { const c = document.querySelector('#perm-strip .perm-card'); return { text: c?.textContent ?? '', dot: !!document.querySelector('#conv-list .conv-item.active .perm-dot') }; })()`);
      if (shotName) await shot(shotName);
      await js(`document.querySelector('#perm-strip .perm-card [data-perm-answer="${answer}"]')?.click()`);
      const [t] = await waitDone(ids);
      await wait(300);
      const gone = await js(`document.getElementById('perm-strip').classList.contains('hidden')`);
      return { t, card, view, gone, log: readLog().filter((e) => e.event === 'permission').pop(), start: lastStart() };
    };
    const a1 = await ask('allow', 'fc-autorisation');
    check('P autorisation : carte « Claude demande l’autorisation » (outil + fichier) + repère dans la liste ; « Autoriser » → action faite', a1.card && /Write/.test(a1.view.text) && /demo-autorisation\.txt/.test(a1.view.text) && a1.view.dot && a1.t?.status === 'done' && /Autorisation : allow/.test(a1.t.output) && a1.gone && a1.start?.args?.['permission-prompt-tool'] === 'stdio', { card: a1.card, view: a1.view, status: a1.t?.status, output: a1.t?.output?.slice(0, 80), gone: a1.gone, tool: a1.start?.args?.['permission-prompt-tool'] });
    const a2 = await ask('always');
    check('P « Toujours (cette session) » : autorisé et règle transmise à Claude pour la session', a2.t?.status === 'done' && /Autorisation : allow \(toujours\)/.test(a2.t.output) && a2.log?.always === true, { output: a2.t?.output?.slice(0, 80), log: a2.log });
    const a3 = await ask('deny');
    check('P « Refuser » : Claude reçoit le refus, activité « Refusé »', a3.t?.status === 'done' && /Autorisation : deny/.test(a3.t.output) && (a3.t.activity ?? []).some((a: any) => /Refusé : Write/.test(a.text)), { output: a3.t?.output?.slice(0, 80), activity: (a3.t?.activity ?? []).map((a: any) => a.text) });
    // « Tout autorisé » : aucune demande (comme avant).
    const bc = await newConv('FC · tout autorisé', { permission: 'bypassPermissions' });
    const [tb] = await waitDone(await send(bc.id, '[fake:perm] écris le fichier'));
    const sb = lastStart();
    check('P « Tout autorisé » : aucune demande d’autorisation, action faite directement', tb?.status === 'done' && /Autorisation : allow/.test(tb.output) && !sb?.args?.['permission-prompt-tool'], { output: tb?.output?.slice(0, 80), tool: sb?.args?.['permission-prompt-tool'] });
  }

  // ---------- L. Session persistante : agent d'arrière-plan (comme l'appli Claude) ----------
  {
    const title = 'FC · agent en arrière-plan';
    const lc = await newConv(title);
    const [l1] = await waitDone(await send(lc.id, "[fake:bg-agent] délai: 3000 lance un agent puis rends-moi la main"));
    const startL = lastStart();
    await select(title);
    await wait(300);
    const strip = await js(`(() => { const s = document.getElementById('bg-agents-strip'); return { shown: !!s && !s.classList.contains('hidden'), text: s?.textContent ?? '' }; })()`);
    const pill = await js(`document.getElementById('agents-btn')?.textContent ?? ''`);
    // Pendant que l'agent travaille, on peut écrire : réponse normale, dans le même process.
    const [l2] = await waitDone(await send(lc.id, '[fake:simple] je peux écrire pendant ce temps'));
    const s2 = lastStart();
    await shot('fc-agent-arriere-plan');
    let follow: any = null;
    for (let i = 0; i < 60 && !follow; i++) {
      await wait(250);
      follow = (await tasks()).find((t) => t.conversationId === lc.id && /Suite/.test(t.title) && t.status === 'done');
    }
    await wait(400);
    const cv = await conv(lc.id);
    const lastMsg = cv?.messages?.filter((m: any) => m.role === 'assistant').pop();
    const strip2 = await js(`document.getElementById('bg-agents-strip')?.classList.contains('hidden')`);
    const replyText = await js(`[...document.querySelectorAll('#messages .msg.assistant .msg-body')].map((e) => e.textContent).join(' | ')`);
    check('L agent d’arrière-plan : la réponse se termine tout de suite (Claude rend la main), sans le texte interne du sous-agent', l1?.status === 'done' && /Agent lancé en arrière-plan/.test(l1.output) && !/TEXTE INTERNE/.test(l1.output) && !/TEXTE INTERNE/.test(replyText), { status: l1?.status, output: l1?.output?.slice(0, 160) });
    check('L agent d’arrière-plan : bandeau « agent Claude en arrière-plan » + compté dans « agents en cours »', strip?.shown === true && /arrière-plan/.test(strip.text) && /agent/.test(pill), { strip, pill });
    check('L on écrit pendant que l’agent travaille : réponse normale, même session, même process', l2?.status === 'done' && s2?.pid === startL?.pid && s2?.sessionOut === startL?.sessionOut, { status: l2?.status, pid: s2?.pid, pid1: startL?.pid });
    check('L résultat de l’agent : revient seul dans la discussion (nouvelle réponse « suite »), bandeau retiré', !!follow && /Résultat de l'agent d'arrière-plan reçu/.test(follow.output) && /Résultat de l'agent d'arrière-plan reçu/.test(lastMsg?.content ?? '') && strip2 === true, { follow: follow?.title, output: follow?.output?.slice(0, 120), last: lastMsg?.content?.slice(0, 120), stripHidden: strip2 });
    // Session ouverte ailleurs (terminal) : au moment de la rouvrir, le hub prévient.
    writeFileSync(join(stateDir, 'agents.json'), JSON.stringify([{ id: 'x', kind: 'interactive', sessionId: cv?.providerSessions?.claude, state: 'idle', cwd: 'ailleurs' }]), 'utf8');
    await js(`window.hub.closeClaudeSession(${JSON.stringify(lc.id)})`);
    await wait(800);
    const [l3] = await waitDone(await send(lc.id, '[fake:simple] encore'));
    writeFileSync(join(stateDir, 'agents.json'), '[]', 'utf8');
    check('L session ouverte ailleurs (terminal) : avertissement dans l’activité de la réponse', l3?.status === 'done' && (l3.activity ?? []).some((a: any) => /aussi ouverte ailleurs/.test(a.text)), (l3?.activity ?? []).map((a: any) => a.text));
    // « Continuer dans un terminal » : refusé sans session (aucun terminal ouvert pendant les tests).
    const fresh = await newConv('FC · sans session');
    const refusal = await js(`window.hub.continueClaudeInTerminal(${JSON.stringify(fresh.id)}).then(() => 'ouvert', (e) => String(e.message ?? e))`);
    check('L « Continuer dans un terminal » refusé tant qu’il n’y a pas de session Claude', /Pas encore de session Claude/.test(refusal), refusal);
    const menu = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('#chat-header .conv-more-btn')?.click();
      await sleep(250);
      const items = [...document.querySelectorAll('.conv-menu [data-conv-action]')].map((b) => b.dataset.convAction);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      return items;
    })()`);
    check('L menu « ⋯ » : « Continuer dans un terminal » et « Redémarrer la session Claude » quand la discussion a une session', menu.includes('terminal') && menu.includes('restart'), menu);
  }

  // ---------- S. Statistiques : mise à jour en place (pas de redessin ni de clignotement) ----------
  {
    const before = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.tabs button[data-view="stats"]').click();
      await sleep(1200);
      const root = document.getElementById('stats-root');
      const stack = root.querySelector('.day-stack') ?? root.querySelector('.stat');
      window.__statStack = stack; // référence (un attribut ajouté serait retiré par la mise à jour en place)
      const kpis = root.querySelector('.stat.kpi');
      window.__statKpi = kpis;
      const sc = root.closest('.view') ?? root;
      sc.scrollTop = 120;
      return { stack: !!stack, kpi: kpis?.textContent ?? '', text: root.textContent, scroll: sc.scrollTop, usage: await window.hub.getUsage() };
    })()`);
    // Mise à jour des compteurs (comme après une réponse) : +5000 tokens aujourd'hui pour Claude.
    const usage = before.usage ?? { days: {} };
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    usage.days[today] ??= {};
    const b = (usage.days[today].claude ??= { inputTokens: 0, outputTokens: 0, cacheTokens: 0, tasks: 0, images: 0, costUsd: 0 });
    b.outputTokens += 5000;
    win.webContents.send('hub:event', { type: 'usage', usage });
    // Et un relevé des journaux de Claude Code (déclenchait une relecture avec état « chargement »).
    win.webContents.send('hub:event', { type: 'claudeLogUsage' });
    await wait(1500);
    const after = await js(`(() => {
      const root = document.getElementById('stats-root');
      const sc = root.closest('.view') ?? root;
      const kpi = window.__statKpi;
      return { same: !!window.__statStack?.isConnected && root.contains(window.__statStack), kpiSame: !!kpi?.isConnected && root.contains(kpi), kpi: kpi?.textContent ?? '', text: root.textContent, scroll: sc.scrollTop };
    })()`);
    await shot('fc-statistiques');
    check(
      'S statistiques : mise à jour des compteurs appliquée EN PLACE (mêmes éléments, chiffres changés, défilement conservé)',
      before?.stack === true && after?.same === true && after?.kpiSame === true && after?.text !== before?.text && after?.scroll === before?.scroll,
      { before: { scroll: before?.scroll }, after: { same: after?.same, kpiSame: after?.kpiSame, scroll: after?.scroll, changed: after?.text !== before?.text } },
    );
    await js(`document.querySelector('.tabs button[data-view="chat"]').click()`);
  }

  // ---------- H. En-tête de discussion compact : une ligne, menu « ⋯ » ----------
  {
    const hc = await newConv('FC · en-tête compact avec un titre assez long pour être tronqué proprement à droite', { permission: 'bypassPermissions' });
    await select('FC · en-tête compact avec un titre assez long pour être tronqué proprement à droite');
    const hd = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const head = document.getElementById('chat-header');
      const r = head.getBoundingClientRect();
      const kids = [...head.children].filter((c) => getComputedStyle(c).display !== 'none');
      const tops = new Set(kids.map((c) => Math.round(c.getBoundingClientRect().top / 8)));
      const res = {
        height: Math.round(r.height),
        oneLine: r.height < 70,
        perm: head.querySelector('.perm-wrap.perm-bypassPermissions .ico-warn') !== null,
        folder: !!head.querySelector('.folder-select'),
        base: !!head.querySelector('.conv-base-select'),
        oldButtons: head.querySelectorAll(':scope > .icon-btn, :scope > button[title^="Supprimer"]').length,
        agentHidden: getComputedStyle(head.querySelector('.agent-tag')).display === 'none',
      };
      head.querySelector('.conv-more-btn').click();
      await sleep(250);
      res.items = [...document.querySelectorAll('.conv-menu [data-conv-action]')].map((b) => b.dataset.convAction);
      res.obsidianLabel = document.querySelector('.conv-menu [data-conv-action="obsidian"]')?.textContent?.trim() ?? null;
      return res;
    })()`);
    await shot('fc-entete-menu');
    const after = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.conv-menu [data-conv-action="rename"]').click();
      await sleep(200);
      const renaming = document.activeElement?.classList.contains('chat-title') && !document.querySelector('.conv-menu');
      document.activeElement?.blur();
      document.querySelector('#chat-header .conv-more-btn').click();
      await sleep(150);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(150);
      return { renaming, closedByEscape: !document.querySelector('.conv-menu') };
    })()`);
    check('H en-tête : une seule ligne, « Tout autorisé » avec l’icône attention, dossier et base visibles, anciens boutons retirés', hd?.oneLine === true && hd?.height < 80 && hd?.perm && hd?.folder && hd?.base && hd?.oldButtons === 0 && hd?.agentHidden, hd);
    check('H menu « ⋯ » : ouvrir le dossier, renommer, renommer l’agent, supprimer', ['folder', 'obsidian', 'rename', 'agent', 'delete'].every((a) => hd?.items?.includes(a)), hd?.items);
    // « Ouvrir dans Obsidian » juste sous « Ouvrir le dossier » (pas de clic : ça lancerait la vraie appli Obsidian).
    const iFolder = hd?.items?.indexOf('folder') ?? -1;
    check(
      'H menu « ⋯ » : « Ouvrir dans Obsidian » juste après « Ouvrir le dossier »',
      iFolder >= 0 && hd?.items?.[iFolder + 1] === 'obsidian' && /Obsidian/.test(hd?.obsidianLabel ?? ''),
      { items: hd?.items, label: hd?.obsidianLabel },
    );
    check('H « Renommer » met le titre en édition ; Échap ferme le menu', after?.renaming === true && after?.closedByEscape === true, after);
    void hc;
  }

  // ---------- SL. Commandes de Claude Code : autocomplétion « / » et envoi TEL QUEL dans la bonne session ----------
  {
    const sc = await newConv('FC · commandes slash');
    await js(`window.hub.updateConversation(${JSON.stringify(sc.id)}, { useKnowledge: true })`);
    await select('FC · commandes slash');
    const menu = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const input = document.getElementById('prompt');
      const type = async (v) => { input.focus(); input.value = v; input.setSelectionRange(v.length, v.length); input.dispatchEvent(new Event('input', { bubbles: true })); await sleep(400); };
      const key = (k) => input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      const m = () => document.querySelector('.slash-menu');
      const names = () => [...m().querySelectorAll('.slash-name')].map((e) => e.textContent);
      // La liste peut demander à Claude (faux) ses commandes : on attend qu'elle arrive.
      await type('/');
      for (let i = 0; i < 40 && !names().length; i++) await sleep(250);
      const all = names();
      const open = !m().classList.contains('hidden');
      const titles = [...m().querySelectorAll('.slash-title')].map((e) => e.textContent);
      await type('/co');
      const co = names();
      const fr = m().querySelector('.slash-item.active .slash-desc')?.textContent ?? '';
      const arg = m().querySelector('.slash-item.active .slash-arg')?.textContent ?? '';
      key('ArrowDown');
      const active2 = m().querySelector('.slash-item.active .slash-name')?.textContent;
      key('Tab');
      await sleep(150);
      const completed = input.value;
      const closedAfter = m().classList.contains('hidden');
      await type('/pdf');
      const plugin = names();
      await type('/anthropic-skills');
      const byAlias = names();
      const skillTag = (await (async () => { await type('/faux'); return m().querySelector('.slash-tag')?.textContent; })());
      key('Escape');
      await sleep(100);
      const escClosed = m().classList.contains('hidden');
      // Envoi de « /context » complété au clavier : Entrée envoie (commande déjà complète).
      await type('/cont');
      key('Enter'); // complète en « /context »
      await sleep(150);
      const afterComplete = input.value;
      input.value = '/context';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(200);
      key('Enter'); // déjà complète : part
      await sleep(600);
      return { open, all, titles, byAlias, co, fr, arg, active2, completed, closedAfter, plugin, skillTag, escClosed, afterComplete, cleared: input.value === '' };
    })()`);
    await shot('fc-slash-menu');
    check(
      'SL « / » : liste des commandes annoncées par Claude (internes masquées, plugin retrouvé par son alias)',
      menu?.open === true && menu?.all?.includes('/compact') && menu?.all?.includes('/context') && !menu?.all?.some((n: string) => n.includes('__')) && menu?.plugin?.[0] === '/pdf' && menu?.byAlias?.[0] === '/pdf',
      menu,
    );
    check(
      'SL catégories : « Hub » (/agents /aide /image /notes /video) en tête, puis « Claude Code »',
      JSON.stringify(menu?.all?.slice(0, 5)) === JSON.stringify(['/agents', '/aide', '/image', '/notes', '/video']) && menu?.titles?.[0] === 'Hub' && menu?.titles?.[1] === 'Claude Code',
      menu,
    );
    // Capture du menu « / » ouvert : catégorie « Hub » en tête, au-dessus de « Claude Code ».
    await js(`(async () => {
      const input = document.getElementById('prompt');
      input.focus(); input.value = '/'; input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 400));
      return !!document.querySelector('.slash-menu');
    })()`);
    await shot('fc-slash-menu-hub');
    const hubMenu = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const input = document.getElementById('prompt');
      const type = async (v) => { input.focus(); input.value = v; input.setSelectionRange(v.length, v.length); input.dispatchEvent(new Event('input', { bubbles: true })); await sleep(300); };
      const m = () => document.querySelector('.slash-menu');
      const rows = () => [...m().querySelectorAll('.slash-item')].map((e) => ({ name: e.querySelector('.slash-name')?.textContent, arg: e.querySelector('.slash-arg')?.textContent ?? '', desc: e.querySelector('.slash-desc')?.textContent ?? '' }));
      await type('/image');
      const image = rows()[0];
      await type('/notes');
      const notes = rows()[0];
      await type('/help');
      const help = rows().map((r) => r.name);
      await type('/agents');
      const agents = rows().map((r) => r.name);
      await type('');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { image, notes, help, agents };
    })()`);
    check(
      'SL commandes du hub : /image et /notes avec indication d’argument et description en français, « /help » retrouve /aide (alias), /agents du hub remplace celui de Claude',
      /detoure/.test(hubMenu?.image?.arg ?? '') && /moteur d.images/.test(hubMenu?.image?.desc ?? '') && /question/.test(hubMenu?.notes?.arg ?? '') && /sans IA/.test(hubMenu?.notes?.desc ?? '') &&
        hubMenu?.help?.[0] === '/aide' && !hubMenu?.help?.includes('/help') && JSON.stringify(hubMenu?.agents) === JSON.stringify(['/agents']),
      hubMenu,
    );
    check(
      'SL filtre et clavier : « /co » → compact puis context, description en français, ↓ puis Tab complète, Échap ferme, étiquette « skill »',
      menu?.co?.[0] === '/compact' && menu?.co?.[1] === '/context' && /Résume la conversation/.test(menu?.fr ?? '') && /summarization/.test(menu?.arg ?? '') &&
        menu?.active2 === '/context' && menu?.completed === '/context ' && menu?.closedAfter === true && menu?.skillTag === 'skill' && menu?.escClosed === true && menu?.afterComplete === '/context ',
      menu,
    );
    await wait(2500);
    const sent = readLog().filter((e) => e.event === 'start' && typeof e.prompt === 'string' && e.prompt.trim() === '/context').pop();
    const anyPrefixed = readLog().some((e) => e.event === 'start' && typeof e.prompt === 'string' && e.prompt.includes('/context') && e.prompt.trim() !== '/context');
    check(
      'SL envoi : « /context » transmis TEL QUEL à Claude (rien devant, même base de connaissances activée), dans la session de cette discussion',
      menu?.cleared === true && !!sent && !anyPrefixed && (await conv(sc.id))?.providerSessions?.claude === sent?.sessionOut,
      { sent: sent?.prompt, sessionOut: sent?.sessionOut, conv: (await conv(sc.id))?.providerSessions, anyPrefixed },
    );
    check('SL résumé automatique : seuil de 300 000 tokens transmis à Claude (CLAUDE_CODE_AUTO_COMPACT_WINDOW)', sent?.autoCompactWindow === '300000', { autoCompactWindow: sent?.autoCompactWindow });
  }

  // ---------- SA. Sous-agents de Claude : modèle et effort propres (menu « Auto » sous le champ) ----------
  {
    const sa = await newConv('FC · sous-agents');
    const [t0] = await waitDone(await send(sa.id, 'premier message sans réglage des sous-agents'));
    const s0 = lastStart();
    check('SA par défaut : aucune variable de sous-agent transmise (Claude garde son comportement)', t0?.status === 'done' && !s0?.subagentModel && !s0?.subagentEffort && !s0?.subagentModelForce, { model: s0?.subagentModel, effort: s0?.subagentEffort, force: s0?.subagentModelForce });
    await select('FC · sous-agents');
    const ui = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (id) => document.getElementById(id);
      $('effort-btn').click();
      await sleep(300);
      const chips = [...document.querySelectorAll('#effort-menu .sub-chip')].map((c) => c.textContent.trim());
      document.querySelector('#effort-menu [data-sub="Modèle:sonnet"]').click();
      await sleep(500);
      const stillOpen = !$('effort-menu').classList.contains('hidden');
      document.querySelector('#effort-menu [data-sub="Effort:medium"]').click();
      await sleep(500);
      const active = [...document.querySelectorAll('#effort-menu .sub-chip.active')].map((c) => c.dataset.sub);
      const mainActive = [...document.querySelectorAll('#effort-menu .effort-row.active')].length;
      const em = $('effort-menu').getBoundingClientRect();
      const inside = em.left >= 0 && em.top >= 0 && em.right <= window.innerWidth && em.bottom <= window.innerHeight;
      const btn = $('effort-btn');
      const r = { chips, stillOpen, active, mainActive, inside, label: btn.textContent.trim(), title: btn.title };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(250);
      r.closed = $('effort-menu').classList.contains('hidden');
      return r;
    })()`);
    check(
      'SA menu « Auto » : section Sous-agents (modèle : comme la discussion / Opus / Sonnet / Haiku ; effort : comme la discussion → Très élevé), choix sans fermer le menu, dans la fenêtre',
      ui.chips.length === 9 && ui.chips.filter((c: string) => c === 'Comme la discussion').length === 2 && ui.stillOpen && ui.active.includes('Modèle:sonnet') && ui.active.includes('Effort:medium') && ui.mainActive === 1 && ui.inside && ui.closed,
      ui,
    );
    check('SA bouton : « Auto +SA », infobulle « Sous-agents : Sonnet, effort moyen »', /^Auto\s*\+SA$/.test(ui.label) && /Sous-agents : Sonnet, effort moyen/.test(ui.title), { label: ui.label, title: ui.title });
    const c1 = await conv(sa.id);
    check('SA réglages enregistrés dans la discussion (effort principal inchangé)', c1?.subagentModel === 'sonnet' && c1?.subagentEffort === 'medium' && !c1?.effort, { model: c1?.subagentModel, effort: c1?.subagentEffort, main: c1?.effort });
    const [t1] = await waitDone(await send(sa.id, 'deuxième message avec sous-agents Sonnet'));
    const s1 = lastStart();
    check(
      'SA transmis à Claude : CLAUDE_CODE_SUBAGENT_MODEL=sonnet (imposé), CLAUDE_CODE_SUBAGENT_EFFORT=medium, session reprise (même conversation)',
      t1?.status === 'done' && s1?.subagentModel === 'sonnet' && s1?.subagentModelForce === '1' && s1?.subagentEffort === 'medium' && s1?.sessionIn === s0?.sessionOut && !s1?.args?.model,
      { status: t1?.status, model: s1?.subagentModel, force: s1?.subagentModelForce, effort: s1?.subagentEffort, sessionIn: s1?.sessionIn, before: s0?.sessionOut, mainModel: s1?.args?.model },
    );
    await js(`window.hub.updateConversation(${JSON.stringify(sa.id)}, { subagentModel: 'inherit', subagentEffort: 'inherit' })`);
    const [t2] = await waitDone(await send(sa.id, 'troisième message, retour au comportement normal'));
    const s2 = lastStart();
    const c2 = await conv(sa.id);
    check('SA « Comme la discussion » : réglages retirés, plus aucune variable transmise', t2?.status === 'done' && !c2?.subagentModel && !c2?.subagentEffort && !s2?.subagentModel && !s2?.subagentEffort, { conv: [c2?.subagentModel, c2?.subagentEffort], sent: [s2?.subagentModel, s2?.subagentEffort] });
  }

  // ---------- T. Barre du haut : une pastille « N IA », filtre de dossier en tête des listes ----------
  {
    // Un agent qui tourne, pour que la pastille « agents en cours » soit là aussi (cas le plus chargé), à 1280 px.
    const tc = await newConv('FC · barre du haut');
    const [longId] = await send(tc.id, '[fake:long] réponse longue pendant le test de la barre du haut');
    const [w0, h0] = win.getContentSize();
    win.setContentSize(1280, h0);
    await wait(700);
    const bar = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.tabs button[data-view="chat"]').click();
      await sleep(400);
      const top = document.querySelector('.topbar');
      const tb = top.getBoundingClientRect();
      const shown = [...top.children].filter((c) => getComputedStyle(c).display !== 'none' && c.getBoundingClientRect().width > 0);
      const rects = shown.map((c) => c.getBoundingClientRect());
      const mids = rects.filter((r) => r.height > 0).map((r) => r.top + r.height / 2);
      const overlaps = rects.some((a, i) => rects.some((b, j) => j > i && a.right > b.left + 1 && b.right > a.left + 1));
      const right = [...top.querySelectorAll('.agents-picker, .usage-picker, .ia-picker')].filter((c) => c.getBoundingClientRect().width > 0 && !c.querySelector(':scope > button.hidden')).map((c) => c.className);
      const btn = document.getElementById('ia-btn');
      const res = {
        width: innerWidth,
        oneLine: Math.max(...mids) - Math.min(...mids) <= 4 && tb.height <= 70,
        inside: rects.every((r) => r.right <= tb.right + 1 && r.left >= tb.left - 1),
        overlaps,
        right,
        agentsShown: !document.getElementById('agents-btn').classList.contains('hidden'),
        iaPills: top.querySelectorAll('#ia-btn').length,
        oldPills: document.querySelectorAll('#provider-pills, .pill, .web-pill').length,
        folderInTop: !!top.querySelector('.folder-picker, #folder-btn'),
        label: btn.textContent.trim(),
        dot: btn.querySelector('.dot')?.className,
      };
      btn.click();
      await sleep(350);
      const menu = document.getElementById('ia-menu');
      const mr = menu.getBoundingClientRect();
      res.menuOpen = !menu.classList.contains('hidden');
      res.menuInside = mr.right <= innerWidth && mr.left >= 0 && mr.bottom <= innerHeight;
      res.sections = [...menu.querySelectorAll('.ia-section')].map((s) => s.textContent.trim());
      res.providers = [...menu.querySelectorAll('.ia-row[data-provider]')].map((r) => r.dataset.provider + ':' + r.querySelector('.ia-detail').textContent.trim());
      res.sites = [...menu.querySelectorAll('.ia-row[data-web]')].map((r) => r.dataset.web + ':' + r.querySelector('.ia-detail').textContent.trim());
      res.settings = !!menu.querySelector('#ia-settings svg') && /Réglages des IA/.test(menu.querySelector('#ia-settings').textContent);
      const p = await window.hub.listProviders();
      res.expected = p.filter((x) => x.available || !x.optional).length;
      return res;
    })()`);
    await shot('fc-barre-haut');
    const esc = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(200);
      const closedByEscape = document.getElementById('ia-menu').classList.contains('hidden');
      // Clic ailleurs : ferme aussi.
      document.getElementById('ia-btn').click();
      await sleep(200);
      const reopened = !document.getElementById('ia-menu').classList.contains('hidden');
      document.getElementById('messages').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      await sleep(200);
      const closedByClick = document.getElementById('ia-menu').classList.contains('hidden');
      // « Réglages des IA… » : ouvre Réglages sur la section des IA connectées, panneau fermé.
      document.getElementById('ia-btn').click();
      await sleep(200);
      document.getElementById('ia-settings').click();
      await sleep(1500);
      const h2 = document.getElementById('settings-providers').getBoundingClientRect();
      const settings = document.querySelector('#view-settings.active') !== null && document.getElementById('ia-menu').classList.contains('hidden') && h2.top >= 0 && h2.top < innerHeight;
      document.querySelector('.tabs button[data-view="chat"]').click();
      await sleep(400);
      return { closedByEscape, reopened, closedByClick, settings };
    })()`);
    const nRows = (bar?.providers?.length ?? 0) + (bar?.sites?.length ?? 0);
    check(
      'T barre du haut : une seule pastille « N IA », plus aucune pastille d’IA ni filtre de dossier en haut',
      bar?.iaPills === 1 && bar?.oldPills === 0 && bar?.folderInTop === false && new RegExp(`^${nRows} IA`).test(bar?.label ?? ''),
      bar,
    );
    check('T pastille « IA » : point vert (faux Claude, Ollama ou ComfyUI simulé sans souci) ou ambre si une IA a un souci', /dot (on|warn)/.test(bar?.dot ?? ''), bar?.dot);
    check(
      'T panneau « IA » : IA connectées (dont Claude) + sites web (ChatGPT, Gemini, Claude) + « Réglages des IA… »',
      bar?.menuOpen === true &&
        bar?.menuInside === true &&
        bar?.sections?.join('|') === 'IA connectées|Sites web' &&
        bar?.providers?.length === bar?.expected &&
        bar?.providers?.some((x: string) => x.startsWith('claude:')) &&
        ['chatgpt', 'gemini', 'claude'].every((id) => bar?.sites?.some((x: string) => x.startsWith(id + ':'))) &&
        bar?.settings === true,
      { providers: bar?.providers, sites: bar?.sites, sections: bar?.sections, inside: bar?.menuInside },
    );
    check('T barre du haut à 1280 px : une seule ligne, rien ne déborde ni ne se chevauche (agents en cours, limites, IA)', Math.abs((bar?.width ?? 0) - 1280) <= 24 && bar?.oneLine === true && bar?.inside === true && bar?.overlaps === false && bar?.agentsShown === true && bar?.right?.length === 3, bar);
    check('T panneau « IA » : fermé par Échap et par un clic ailleurs ; « Réglages des IA… » ouvre la section des IA', esc?.closedByEscape === true && esc?.reopened === true && esc?.closedByClick === true && esc?.settings === true, esc);

    // En-tête de discussion à 1280 px, cas le plus chargé (plusieurs IA, agent renommé, long titre, base) : « ⋯ » entier et cliquable.
    const hdr = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const provs = (await window.hub.listProviders()).map((p) => p.id).slice(0, 4);
      const c = await window.hub.createConversation({ participants: provs.map((providerId) => ({ providerId })) });
      await window.hub.updateConversation(c.id, { title: 'FC · un titre de discussion vraiment très long pour remplir tout l’en-tête', agent: 'Agent renommé assez long' });
      await sleep(600);
      const item = [...document.querySelectorAll('#conv-list [data-id]')].find((e) => e.dataset.id === c.id);
      item?.click();
      await sleep(600);
      const head = document.getElementById('chat-header');
      const hb = head.getBoundingClientRect();
      const btn = head.querySelector('.conv-more-btn');
      const b = btn.getBoundingClientRect();
      const kids = [...head.children].filter((k) => getComputedStyle(k).display !== 'none' && k.getBoundingClientRect().width > 0);
      const rects = kids.map((k) => k.getBoundingClientRect());
      const overlaps = rects.some((a, i) => rects.some((r, j) => j > i && a.right > r.left + 1 && r.right > a.left + 1));
      const mids = rects.map((r) => r.top + r.height / 2);
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      btn.click();
      await sleep(300);
      const menu = head.querySelector('.conv-menu')?.getBoundingClientRect();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(200);
      return {
        provs: provs.length, vw: innerWidth, btnW: Math.round(b.width), btnRight: Math.round(b.right), headRight: Math.round(hb.right - parseFloat(getComputedStyle(head).paddingRight)),
        full: b.width >= 30 && b.right <= hb.right - 4 && b.left >= hb.left, clickable: hit === btn || btn.contains(hit),
        overlaps, oneLine: Math.max(...mids) - Math.min(...mids) <= 4, noScroll: head.scrollWidth <= head.clientWidth + 1,
        menuInside: !!menu && menu.right <= innerWidth && menu.left >= 0,
        selW: [...head.querySelectorAll('.sel-ico')].map((e) => Math.round(e.getBoundingClientRect().width)),
        tagsCut: [...head.querySelectorAll('.tag')].filter((t) => getComputedStyle(t).display !== 'none' && !t.classList.contains('agent-tag') && t.scrollWidth > t.clientWidth + 1).map((t) => t.textContent),
        listNoHScroll: (() => { const l = document.getElementById('conv-list'); return l.scrollWidth <= l.clientWidth + 1; })(),
        sum: [...head.querySelectorAll('.ptag-sum')].filter((t) => getComputedStyle(t).display !== 'none').map((t) => t.textContent + ' / ' + t.title),
      };
    })()`);
    await shot('fc-entete-1280');
    check('T en-tête de discussion à 1280 px (4 IA, agent renommé, long titre) : « ⋯ » entier, cliquable, rien ne déborde ni ne se chevauche ; liste sans barre horizontale', hdr?.full === true && hdr?.clickable === true && hdr?.overlaps === false && hdr?.oneLine === true && hdr?.noScroll === true && hdr?.menuInside === true && hdr?.selW?.every((w: number) => w >= 90) && hdr?.tagsCut?.length === 0 && hdr?.listNoHScroll === true, hdr);

    // Filtre de dossier en tête de la liste des discussions (et des workflows), fonctionnel.
    const dirT = join(outDir, 'dossier-barre-haut');
    mkdirSync(dirT, { recursive: true });
    const ft = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const f = await window.hub.addFolder(${JSON.stringify(dirT)});
      const c = await window.hub.createConversation({ cwd: ${JSON.stringify(dirT)} });
      await window.hub.updateConversation(c.id, { title: 'FC · discussion du dossier T' });
      await window.hub.setActiveFolder('');
      await sleep(400);
      const side = document.querySelector('#view-chat .sidebar');
      const kids = [...side.children].filter((e) => getComputedStyle(e).display !== 'none');
      const picker = side.querySelector('.folder-picker');
      const btn = document.getElementById('folder-btn');
      const res = {
        order: kids.map((e) => e.id || e.className),
        fullWidth: Math.abs(btn.getBoundingClientRect().width - document.getElementById('new-conv-btn').getBoundingClientRect().width) <= 2,
        wfPicker: !!document.querySelector('#view-workflows .sidebar .folder-picker #wf-folder-btn'),
        before: document.querySelectorAll('#conv-list .conv-item').length,
        label0: btn.textContent.trim(),
      };
      res.headOfList = kids.indexOf(picker) === kids.findIndex((e) => e.id === 'new-conv-btn') + 1 && kids.indexOf(picker) < kids.findIndex((e) => e.id === 'conv-list');
      btn.click();
      await sleep(300);
      const menu = document.getElementById('folder-menu');
      const mr = menu.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      res.menuBelow = !menu.classList.contains('hidden') && mr.top >= br.bottom && mr.top - br.bottom < 16 && Math.abs(mr.left - br.left) <= 2;
      // Pas recouvert : le point au centre de la 1re entrée du menu est bien le menu (pas la liste ni un autre panneau).
      const first = menu.querySelector('.folder-item');
      const fr = first.getBoundingClientRect();
      res.menuOnTop = menu.contains(document.elementFromPoint(fr.left + fr.width / 2, fr.top + fr.height / 2));
      const item = [...menu.querySelectorAll('.folder-item')].find((e) => e.title === ${JSON.stringify(dirT)});
      item?.click();
      await sleep(600);
      res.filtered = [...document.querySelectorAll('#conv-list .conv-item .conv-title')].map((e) => e.textContent);
      res.label1 = btn.textContent.trim();
      res.wfLabel = document.getElementById('wf-folder-btn').textContent.trim();
      res.hint = document.getElementById('conv-folder-hint').classList.contains('hidden') ? '' : document.getElementById('conv-folder-hint').textContent.trim();
      res.hintHeight = Math.round(document.getElementById('conv-folder-hint').getBoundingClientRect().height);
      res.menuClosed = menu.classList.contains('hidden');
      return res;
    })()`);
    await shot('fc-filtre-dossier');
    const ft2 = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.getElementById('folder-btn').click();
      await sleep(250);
      [...document.querySelectorAll('#folder-menu .folder-item')].find((e) => e.textContent.includes('Tous les dossiers'))?.click();
      await sleep(600);
      return {
        after: document.querySelectorAll('#conv-list .conv-item').length,
        label: document.getElementById('folder-btn').textContent.trim(),
        hintHidden: document.getElementById('conv-folder-hint').classList.contains('hidden'),
        filterBar: document.querySelectorAll('.conv-filter-bar').length,
      };
    })()`);
    check(
      'T filtre de dossier : en tête de la liste des discussions (sous « + Nouvelle discussion »), pleine largeur, aussi en tête des workflows',
      ft?.headOfList === true && ft?.fullWidth === true && ft?.wfPicker === true && /Tous les dossiers/.test(ft?.label0 ?? ''),
      ft,
    );
    check('T filtre de dossier : menu ouvert juste sous le bouton, au premier plan', ft?.menuBelow === true && ft?.menuOnTop === true, ft);
    check(
      'T filtre de dossier : choisir un dossier filtre la liste (et les deux boutons), avec « N discussions masquées · Tout afficher » sous le filtre',
      ft?.menuClosed === true &&
        ft?.filtered?.length === 1 &&
        ft?.filtered?.[0] === 'FC · discussion du dossier T' &&
        /dossier-barre-haut/.test(ft?.label1 ?? '') &&
        /dossier-barre-haut/.test(ft?.wfLabel ?? '') &&
        /^\d+ discussions? masquées?\s*Tout afficher$/.test(ft?.hint ?? '') &&
        ft?.hintHeight > 0 &&
        ft?.hintHeight < 22,
      ft,
    );
    check('T filtre de dossier : « Tous les dossiers » rétablit toute la liste', ft?.before > 1 && ft2?.after === ft?.before && /Tous les dossiers/.test(ft2?.label ?? '') && ft2?.hintHidden === true && ft2?.filterBar === 0, { before: ft?.before, ...ft2 });

    await js(`window.hub.cancelTask(${JSON.stringify(longId)})`);
    await waitDone([longId], 30);
    win.setContentSize(w0, h0);
    await wait(400);
  }

  // ---------- I. Images citées dans une réponse de Claude : vignettes dans la discussion ----------
  {
    const png = fakeIllustration(2, 64);
    // I1. Image dans un dossier du hub (espace de travail) : affichée telle quelle.
    const capDir = join(workspace, 'captures');
    mkdirSync(capDir, { recursive: true });
    const inHub = join(capDir, 'maquette A.png');
    writeFileSync(inHub, png);
    const ci = await newConv('FC · images citées');
    const [t1] = await waitDone(await send(ci.id, `[fake:echo] Voici la maquette : ${inHub}`));
    const m1 = (await conv(ci.id))?.messages?.filter((m: any) => m.role === 'assistant').pop();
    check('I1 image citée (dossier du hub) : jointe au message de réponse', t1?.status === 'done' && (m1?.images ?? []).some((p: string) => p.toLowerCase() === inHub.toLowerCase()), { status: t1?.status, images: m1?.images });
    const ui = await lastTurn('FC · images citées');
    const thumbs = await js(`[...document.querySelectorAll('#messages .msg.assistant')].pop()?.querySelectorAll('.thumbs img').length ?? 0`);
    check('I1 vignette affichée sous la réponse', thumbs >= 1, { thumbs, ui });
    // I2. Lien Markdown relatif au dossier de la discussion, hors des dossiers du hub : copie dans les pièces jointes.
    const proj = join(tmpdir(), `hub-cite-proj-${Date.now()}`);
    mkdirSync(join(proj, 'captures'), { recursive: true });
    writeFileSync(join(proj, 'captures', 'maq b.png'), png);
    const outside = join(tmpdir(), `hub-cite-hors-${Date.now()}.png`);
    writeFileSync(outside, png);
    await js(`window.hub.updateConversation(${JSON.stringify(ci.id)}, { cwd: ${JSON.stringify(proj)} })`);
    const [t2] = await waitDone(await send(ci.id, `[fake:echo] Capture : ![maquette](<captures/maq b.png>) et une autre hors du projet : ${outside}`));
    const m2 = (await conv(ci.id))?.messages?.filter((m: any) => m.role === 'assistant').pop();
    const imgs: string[] = m2?.images ?? [];
    check(
      'I2 lien relatif au dossier de la discussion → copie affichable ; chemin hors projet et hors hub ignoré',
      t2?.status === 'done' && imgs.length === 1 && /cite-[0-9a-f]{10}-maq_b\.png$/.test(imgs[0]) && existsSync(imgs[0]),
      { status: t2?.status, images: imgs },
    );
  }

  // ---------- C. chercher_notes appelé par Claude (MCP réel) ----------
  {
    await js(`window.hub.writeNote('Cuisine/tarte-aux-pommes.md', '# Tarte aux pommes\\n\\nPour la tarte, prendre des pommes Boskoop ou Reine des reinettes : elles tiennent à la cuisson.\\n')`);
    const c = await newConv('FC · notes');
    const [t] = await waitDone(await send(c.id, '[fake:notes] question: Quelles pommes pour la tarte ?'), 180);
    const tool = readLog().filter((e) => e.event === 'tool' && e.name === 'mcp__hub__chercher_notes').pop();
    check('C chercher_notes : outil appelé via le serveur MCP du hub, sans erreur', !!tool && !tool.isError && /tarte-aux-pommes/.test(tool.result), tool ?? 'aucun appel');
    check('C chercher_notes : passage trouvé dans la réponse', t?.status === 'done' && /Boskoop/.test(t.output), { status: t?.status, error: t?.error, output: t?.output?.slice(0, 300) });
    check('C chercher_notes : activité « outil » visible dans la tâche', t?.activity?.some((a: any) => a.kind === 'tool' && /chercher_notes/.test(a.text)), t?.activity?.map((a: any) => a.text));
  }

  // ---------- D. Pièces jointes : chemins dans le prompt + --add-dir ----------
  {
    const c = await newConv('FC · pièces jointes');
    const png = fakeIllustration(1, 64).toString('base64');
    const txt = Buffer.from('Ligne secrète 42\n', 'utf8').toString('base64');
    const img = await js(`window.hub.saveAttachment(${JSON.stringify(c.id)}, ${JSON.stringify(png)}, 'photo test.png')`);
    const file = await js(`window.hub.saveAttachment(${JSON.stringify(c.id)}, ${JSON.stringify(txt)}, 'notes.txt')`);
    const [t] = await waitDone(await send(c.id, '[fake:attachments] Lis ces fichiers', [img, file]));
    const att = readLog().filter((e) => e.event === 'attachments').pop();
    check('D pièces jointes : 2/2 fichiers lus par le faux Claude dans les dossiers --add-dir', t?.status === 'done' && /2\/2 lisibles/.test(t.output), { status: t?.status, error: t?.error, report: att?.report });
    const ui = await lastTurn('FC · pièces jointes');
    check('D pièces jointes : image jointe visible dans la bulle utilisateur', ui.userThumbs === 1, ui);
    await shot('fc-03-pieces-jointes');
    const [t2] = await waitDone(await send(c.id, '[fake:attachments] et maintenant ?'));
    const s2 = lastStart();
    const attDir = join(outDir, 'attachments', c.id).toLowerCase();
    check('D pièces jointes : message suivant, dossier des pièces jointes toujours ouvert (--add-dir)', t2?.status === 'done' && (s2?.args?.addDir ?? []).some((d: string) => d.toLowerCase() === attDir), { addDir: s2?.args?.addDir, attDir });
  }

  // ---------- B. Délégation à l'Illustrateur (MCP réel) + fond_transparent + détourage réel ----------
  {
    // Modèle de détourage : cache (comme --smoke=cutout), puis chargement dans le worker WebGPU.
    const cache = process.env.HUB_CUTOUT_CACHE;
    if (cache && existsSync(cache)) {
      mkdirSync(join(outDir, 'models', 'cutout'), { recursive: true });
      cpSync(cache, join(outDir, 'models', 'cutout'), { recursive: true });
    }
    const prep = await js(`(async () => { try { const t = window.__hubCutoutTest; const plan = await t.detectPlan(); await t.prepare(); return { plan, status: await window.hub.cutoutStatus() }; } catch (e) { return { error: String(e && e.message || e) }; } })()`);
    check('B détourage : modèle BiRefNet prêt (WebGPU)', !prep?.error && prep?.plan?.device !== 'wasm', prep);
    if (cache && !prep?.error) {
      mkdirSync(cache, { recursive: true });
      cpSync(join(outDir, 'models', 'cutout'), cache, { recursive: true });
    }

    // Mode image : réel (ComfyUI Z-Image) si installé et libre, sinon simulé (HUB_FAKE_IMAGE=1).
    let imageMode = 'réel (ComfyUI Z-Image)';
    if (process.env.HUB_FAKE_IMAGE === '1') imageMode = 'simulé (HUB_FAKE_IMAGE=1 demandé)';
    else {
      const comfy = provs.find((p) => p.id === 'comfyui');
      const queue: any = await fetch('http://127.0.0.1:8188/queue', { signal: AbortSignal.timeout(2000) })
        .then((r) => r.json())
        .catch(() => null);
      const busy = !!queue && ((queue.queue_running?.length ?? 0) > 0 || (queue.queue_pending?.length ?? 0) > 0);
      if (!comfy?.available || busy) {
        imageMode = `simulé (ComfyUI ${!comfy?.available ? `absent : ${comfy?.detail}` : 'occupé par une autre génération'})`;
        process.env.HUB_FAKE_IMAGE = '1';
        provs = await providers();
      }
    }
    console.log(`FAKECLAUDE Mode image : ${imageMode}`);

    const runDelegation = async (title: string, keyword: string) => {
      const c = await newConv(title);
      await select(title);
      const [p] = await waitDone(await send(c.id, `${keyword} Dessine un personnage`), 900);
      const kids = (await tasks()).filter((t) => t.parentTaskId === p?.id);
      return { c, p, kids, tool: readLog().filter((e) => e.event === 'tool' && e.name === 'mcp__hub__demander_a').pop() };
    };
    let d = await runDelegation('FC · délégation transparente', '[fake:delegate-transparent]');
    if (!imageMode.startsWith('simulé') && d.kids[0]?.status !== 'done') {
      console.log(`FAKECLAUDE ComfyUI réel en échec (${d.kids[0]?.error ?? d.p?.error}) : nouvel essai en mode simulé`);
      imageMode = `simulé (ComfyUI réel en échec : ${String(d.kids[0]?.error ?? d.p?.error).slice(0, 120)})`;
      process.env.HUB_FAKE_IMAGE = '1';
      provs = await providers();
      d = await runDelegation('FC · délégation transparente (simulée)', '[fake:delegate-transparent]');
    }
    const { p, kids, tool } = d;
    check('B délégation : demander_a appelé avec fond_transparent: true, résultat sans erreur', !!tool && tool.input?.fond_transparent === true && !tool.isError, tool ? { input: tool.input, isError: tool.isError, result: tool.result?.slice(0, 300) } : 'aucun appel');
    check('B délégation : tâche parente terminée', p?.status === 'done' && p.output.includes(SIGNATURE), { status: p?.status, error: p?.error, output: p?.output?.slice(0, 300) });
    const kid = kids[0];
    check('B délégation : sous-tâche enfant Illustrateur (ComfyUI) liée à la parente', kids.length === 1 && kid.agent === 'Illustrateur' && kid.providerId === 'comfyui' && kid.status === 'done' && kid.conversationId === null, kids.map((k) => ({ agent: k.agent, provider: k.providerId, status: k.status, error: k.error, conv: k.conversationId })));
    const kidImgs: string[] = kid?.images ?? [];
    const cut = kidImgs.find((x) => x.toLowerCase().endsWith('-detoure.png'));
    check('B délégation : image originale + version -detoure.png créées', kidImgs.length === 2 && !!cut && kidImgs.every((x) => existsSync(x)), kidImgs);
    if (cut) {
      const st = alphaStats(cut);
      check('B détourage : vrai canal alpha (pixels transparents ET opaques)', st.transparent > 0.05 && st.opaque > 0.02, st);
    }
    check('B délégation : le résultat de l’outil signale la version détourée', /détourée, fond transparent/.test(tool?.result ?? ''), tool?.result?.slice(0, 400));
    const pc = await conv(d.c.id);
    const msg = pc?.messages?.filter((m: any) => m.role === 'assistant').pop();
    check('B recopie : images de la sous-tâche recopiées dans le message de la discussion', kidImgs.length > 0 && kidImgs.every((x) => msg?.images?.includes(x)), { message: msg?.images, kid: kidImgs });
    const ui = await lastTurn(pc.title);
    check('B interface : vignettes (dont la transparente) et puce « ↪ Illustrateur » dans la bulle parente', ui.thumbs >= 2 && ui.transparentThumbs >= 1 && ui.chips.some((x: string) => x.includes('Illustrateur')), ui);
    await js(`(() => { const m = document.getElementById('messages'); if (m) m.scrollTop = m.scrollHeight; })()`);
    await wait(800);
    await shot('fc-04-delegation-discussion');
    const detail = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      [...document.querySelectorAll('#messages .deleg-chip')].pop()?.click();
      await sleep(900);
      return { view: document.querySelector('.tabs button.active')?.dataset.view, childRows: document.querySelectorAll('td.title.child').length, parentLink: document.querySelector('.deleg-parent')?.textContent?.trim() ?? null };
    })()`);
    check('B interface : vue Tâches avec la sous-tâche enfant et le lien vers la parente', detail.childRows >= 1 && !!detail.parentLink, detail);
    await shot('fc-05-delegation-taches');

    // B2. fond_transparent: false alors que la demande dit « fond transparent » : le paramètre explicite gagne.
    const d2 = await runDelegation('FC · délégation opaque', '[fake:delegate]');
    const k2 = d2.kids[0];
    check(
      'B2 délégation fond_transparent: false : aucune version détourée (paramètre explicite prioritaire sur les mots de la demande)',
      d2.p?.status === 'done' && d2.tool?.input?.fond_transparent === false && k2?.status === 'done' && (k2.images ?? []).length === 1 && !(k2.images ?? []).some((x: string) => x.endsWith('-detoure.png')),
      { status: d2.p?.status, error: d2.p?.error ?? k2?.error, images: k2?.images, input: d2.tool?.input },
    );
    check('B mode image utilisé', true, imageMode);

    // B3. Outils lister_modeles / lancer_workflow appelés par le faux Claude via le vrai serveur MCP du hub.
    // Toujours en images SIMULÉES : le résultat doit être déterministe (modèle, taille, graine, nombre d'images).
    const realImages = process.env.HUB_FAKE_IMAGE;
    process.env.HUB_FAKE_IMAGE = '1';
    provs = await providers();
    try {
      const cm = await newConv('FC · lister modèles');
      await select('FC · lister modèles');
      const [pm] = await waitDone(await send(cm.id, '[fake:models] Quels modèles sont installés ?'), 180);
      const tm = readLog().filter((e) => e.event === 'tool' && e.name === 'mcp__hub__lister_modeles').pop();
      check('B3 lister_modeles : outil appelé via le serveur MCP du hub, sans erreur', !!tm && !tm.isError && /Modèles d'images/.test(tm.result) && /Workflows d'images/.test(tm.result), tm ? { isError: tm.isError, result: tm.result?.slice(0, 400) } : 'aucun appel');
      check('B3 lister_modeles : liste les workflows lançables (sdxl) et la section Ollama', /- sdxl —/.test(tm?.result ?? '') && /Ollama/.test(tm?.result ?? ''), tm?.result?.slice(0, 600));
      check('B3 lister_modeles : tâche terminée, activité « outil » visible', pm?.status === 'done' && pm.output.includes(SIGNATURE) && pm.activity?.some((a: any) => a.kind === 'tool' && /lister_modeles/.test(a.text)), { status: pm?.status, error: pm?.error, activity: pm?.activity?.map((a: any) => a.text) });
      const cmi = await newConv('FC · lister modèles (workflows)');
      const [pm2] = await waitDone(await send(cmi.id, '[fake:models] type : workflows'), 180);
      const tm2 = readLog().filter((e) => e.event === 'tool' && e.name === 'mcp__hub__lister_modeles').pop();
      check('B3 lister_modeles type=workflows : seulement les workflows', pm2?.status === 'done' && tm2?.input?.type === 'workflows' && /Workflows d'images/.test(tm2.result) && !/Modèles Ollama/.test(tm2.result), { status: pm2?.status, input: tm2?.input, result: tm2?.result?.slice(0, 300) });

      const wf = async (title: string, extra: string) => {
        const c = await newConv(title);
        await select(title);
        const [pw] = await waitDone(await send(c.id, `[fake:workflow] ${extra}`), 300);
        const kidsW = (await tasks()).filter((t) => t.parentTaskId === pw?.id);
        return { c, pw, kidsW, tw: readLog().filter((e) => e.event === 'tool' && e.name === 'mcp__hub__lancer_workflow').pop() };
      };
      const w = await wf('FC · lancer workflow', 'Lance le workflow sdxl en 768x512');
      check('B3 lancer_workflow : outil appelé avec les bons paramètres, sans erreur', !!w.tw && !w.tw.isError && w.tw.input?.workflow === 'sdxl' && w.tw.input?.taille === '768x512' && w.tw.input?.nombre === 2, w.tw ? { input: w.tw.input, isError: w.tw.isError, result: w.tw.result?.slice(0, 400) } : 'aucun appel');
      check('B3 lancer_workflow : tâche parente terminée', w.pw?.status === 'done' && w.pw.output.includes(SIGNATURE), { status: w.pw?.status, error: w.pw?.error, output: w.pw?.output?.slice(0, 300) });
      const kw = w.kidsW[0];
      check('B3 lancer_workflow : sous-tâche Illustrateur (ComfyUI) liée à la parente, modèle = workflow demandé', w.kidsW.length === 1 && kw.agent === 'Illustrateur' && kw.providerId === 'comfyui' && kw.status === 'done' && kw.model === 'sdxl' && kw.conversationId === null, w.kidsW.map((k) => ({ agent: k.agent, provider: k.providerId, status: k.status, model: k.model, error: k.error })));
      const wImgs: string[] = kw?.images ?? [];
      check('B3 lancer_workflow : 2 images produites (chemins absolus existants)', wImgs.length === 2 && wImgs.every((x) => isAbsolute(x) && existsSync(x)), wImgs);
      check('B3 lancer_workflow : réglages (taille, graine, nombre) rapportés dans le résultat', /768x512/.test(w.tw?.result ?? '') && /graine 7/.test(w.tw?.result ?? '') && /2 image/.test(w.tw?.result ?? ''), w.tw?.result?.slice(0, 500));
      const pcw = await conv(w.c.id);
      const mw = pcw?.messages?.filter((m: any) => m.role === 'assistant').pop();
      check('B3 lancer_workflow : images recopiées dans le message de la discussion parente', wImgs.length > 0 && wImgs.every((x) => mw?.images?.includes(x)), { message: mw?.images, kid: wImgs });

      const bad = await wf('FC · lancer workflow inconnu', 'workflow : inexistant');
      check('B3 lancer_workflow : workflow inconnu → erreur claire listant les workflows, aucune sous-tâche', !!bad.tw && bad.tw.isError === true && /Workflow inconnu/.test(bad.tw.result) && /sdxl/.test(bad.tw.result) && bad.kidsW.length === 0 && bad.pw?.status === 'done', { isError: bad.tw?.isError, result: bad.tw?.result?.slice(0, 300), kids: bad.kidsW.length, status: bad.pw?.status });
      const empty = await wf('FC · lancer workflow sans prompt', 'sans-prompt');
      check('B3 lancer_workflow : prompt vide → erreur claire, aucune sous-tâche', !!empty.tw && empty.tw.isError === true && /Prompt vide/.test(empty.tw.result) && empty.kidsW.length === 0, { isError: empty.tw?.isError, result: empty.tw?.result?.slice(0, 300), kids: empty.kidsW.length });
      const big = await wf('FC · lancer workflow taille refusée', 'taille : 4000x4000');
      check('B3 lancer_workflow : taille hors limites → erreur claire, aucune sous-tâche', !!big.tw && big.tw.isError === true && /Taille refusée/.test(big.tw.result) && big.kidsW.length === 0, { isError: big.tw?.isError, result: big.tw?.result?.slice(0, 300), kids: big.kidsW.length });
    } finally {
      if (realImages === undefined) delete process.env.HUB_FAKE_IMAGE;
      else process.env.HUB_FAKE_IMAGE = realImages;
      if (imageMode.startsWith('simulé')) process.env.HUB_FAKE_IMAGE = '1';
      provs = await providers();
    }

    // G2. Annulation de la parente pendant la sous-tâche : la sous-tâche est annulée aussi, aucun process ne reste.
    const c3 = await newConv('FC · annulation pendant délégation');
    const [pid3] = await send(c3.id, '[fake:delegate-cancel] Dessine puis annule');
    let child: any;
    for (let i = 0; i < 240 && !child; i++) {
      await wait(500);
      child = (await tasks()).find((t) => t.parentTaskId === pid3 && t.status === 'running');
    }
    await js(`window.hub.cancelTask(${JSON.stringify(pid3)})`);
    const [p3] = await waitDone([pid3], 60);
    const [k3] = child ? await waitDone([child.id], 60) : [];
    const fake3 = logFor().find((e) => e.scenario === 'delegate-cancel');
    await wait(3000);
    check('G2 annulation pendant délégation : parente et sous-tâche annulées', p3?.status === 'cancelled' && k3?.status === 'cancelled', { parent: p3?.status, child: k3?.status, childError: k3?.error });
    // Arrêter interrompt le tour (la session reste ouverte) ; repli : session coupée si Claude ne répond pas.
    const interrupted = readLog().some((e) => e.event === 'end' && e.scenario === 'delegate-cancel' && e.interrupted);
    check('G2 annulation pendant délégation : tour de Claude interrompu (ou Claude arrêté)', !!fake3 && (interrupted || !alive(fake3.pid)), { pid: fake3?.pid, alive: alive(fake3?.pid), interrupted });
  }

  // ---------- HC. Commandes du hub : /aide (/help), /agents, /notes, /image (sans Claude, sans IA) ----------
  {
    const startsCount = () => readLog().filter((e) => e.event === 'start').length;
    const hcv = await newConv('FC · commandes du hub');
    await select('FC · commandes du hub');
    const lastReply = async (id: string) => [...((await conv(id))?.messages ?? [])].reverse().find((m: any) => m.role === 'assistant');
    const ask = async (id: string, text: string) => {
      const ts = await send(id, text);
      if (ts.length) await waitDone(ts, 180);
      await wait(500);
      return { tasks: ts, reply: await lastReply(id) };
    };
    const before = startsCount();
    const aide = await ask(hcv.id, '/aide');
    const help = await ask(hcv.id, '/help');
    const agents = await ask(hcv.id, '/agents');
    check(
      'HC /aide et /help : message « Hub » listant les commandes (une ligne chacune), sans tâche',
      aide.tasks.length === 0 && aide.reply?.providerId === 'hub' && aide.reply?.hub === true && ['/image', '/notes', '/agents', '/video', '/aide'].every((c) => aide.reply.content.includes(c)) && help.reply?.content === aide.reply?.content,
      aide.reply?.content,
    );
    check(
      'HC /agents : liste des agents du hub avec leur IA',
      agents.tasks.length === 0 && agents.reply?.providerId === 'hub' && /Illustrateur/.test(agents.reply?.content ?? '') && /Planificateur/.test(agents.reply?.content ?? '') && /ComfyUI/i.test(agents.reply?.content ?? ''),
      agents.reply?.content?.slice(0, 600),
    );
    // Sans note correspondante, puis avec la note écrite plus haut (section C).
    const nousage = await ask(hcv.id, '/notes');
    const nonote = await ask(hcv.id, '/notes zzqxunique');
    const notes = await ask(hcv.id, '/notes Quelles pommes pour la tarte ?');
    check('HC /notes sans question : mode d’emploi', nousage.tasks.length === 0 && /Utilisation : \/notes <question>/.test(nousage.reply?.content ?? ''), nousage.reply?.content);
    check('HC /notes sans résultat : message clair (aucun passage, ou passages les plus proches)', nonote.reply?.providerId === 'hub' && /Aucun|Notes pour/.test(nonote.reply?.content ?? ''), nonote.reply?.content);
    check(
      'HC /notes avec la note « tarte aux pommes » : passage et note d’origine affichés, sans IA',
      notes.tasks.length === 1 && notes.reply?.hub === true && /tarte-aux-pommes/.test(notes.reply?.content ?? '') && /Boskoop/.test(notes.reply?.content ?? ''),
      notes.reply?.content,
    );
    const imgUsage = await ask(hcv.id, '/image');
    check('HC /image sans description : mode d’emploi', imgUsage.tasks.length === 0 && /Utilisation : \/image/.test(imgUsage.reply?.content ?? '') && /--detoure/.test(imgUsage.reply?.content ?? ''), imgUsage.reply?.content);
    check('HC aucune de ces commandes n’a appelé Claude (0 nouveau démarrage du faux Claude)', startsCount() === before,  { before, after: startsCount() });

    // Contexte : les messages du hub ne sont pas transmis à Claude ensuite.
    const [follow] = await waitDone(await send(hcv.id, 'bonjour après les commandes du hub'), 120);
    const fstart = lastStart();
    check(
      'HC les réponses du hub ne sont pas du contexte pour Claude (ni /aide, ni /agents, ni /notes dans son prompt)',
      follow?.status === 'done' && !/Commandes du hub|Agents du hub|tarte-aux-pommes|Utilisation : \/notes|\/image|\/agents|\/aide|\/help|\/notes/.test(JSON.stringify(fstart?.prompt ?? '')),
      { status: follow?.status, prompt: String(fstart?.prompt ?? '').slice(0, 300) },
    );

    // Affichage : étiquette « Hub » (pas de modèle), puis capture.
    await select('FC · commandes du hub');
    const hcUi = await js(`(async () => {
      await new Promise((r) => setTimeout(r, 300));
      const tags = [...document.querySelectorAll('#messages .tag.p-hub')].map((t) => t.textContent);
      const head = document.querySelector('#messages .reply-head .tag.p-hub')?.parentElement?.textContent ?? '';
      const m = document.getElementById('messages');
      return { tags, head, rows: document.querySelectorAll('#messages .msg.assistant').length };
    })()`);
    check('HC interface : réponses signées « Hub » (sans libellé de modèle)', hcUi?.tags?.length >= 5 && hcUi.tags.every((t: string) => t === 'Hub') && !/par défaut/.test(hcUi.head), hcUi);
    await js(`(() => { const m = document.getElementById('messages'); const aide = [...m.querySelectorAll('.msg.assistant')].find((e) => /Commandes du hub/.test(e.textContent)); aide?.scrollIntoView({ block: 'start' }); })()`);
    await wait(600);
    await shot('fc-hub-commandes');

    // Sans Claude dans la discussion : les commandes marchent aussi.
    const noClaude = await js(`(async () => {
      const c = await window.hub.createConversation({ participants: [{ providerId: 'comfyui' }] });
      return { id: c.id, parts: c.participants.map((p) => p.providerId) };
    })()`);
    const nc = await ask(noClaude.id, '/agents');
    check('HC sans Claude dans la discussion : /agents répond quand même', noClaude.parts.join() === 'comfyui' && nc.reply?.providerId === 'hub' && /Agents du hub/.test(nc.reply?.content ?? ''), { parts: noClaude.parts, reply: nc.reply?.content?.slice(0, 120) });

    // /image : moteur simulé ou réel (mode choisi en B). Image simple puis détourée.
    const img1 = await ask(hcv.id, '/image un petit robot rouge, fond uni');
    const t1 = (await tasks()).find((t) => t.id === img1.tasks[0]);
    check(
      'HC /image <description> : une tâche du moteur d’images, une image dans la discussion',
      img1.tasks.length === 1 && t1?.providerId === 'comfyui' && t1?.status === 'done' && (img1.reply?.images?.length ?? 0) === 1 && existsSync(img1.reply.images[0]),
      { status: t1?.status, error: t1?.error, images: img1.reply?.images },
    );
    const img2 = await ask(hcv.id, '/image --detoure un petit robot rouge, fond uni');
    const t2 = (await tasks()).find((t) => t.id === img2.tasks[0]);
    check(
      'HC /image --detoure <description> : image + version détourée (-detoure.png), sans le mot-clé dans le prompt',
      t2?.status === 'done' && (img2.reply?.images ?? []).some((x: string) => x.toLowerCase().endsWith('-detoure.png')) && !/--detoure/.test(t2?.prompt ?? ''),
      { status: t2?.status, error: t2?.error, images: img2.reply?.images, prompt: t2?.prompt },
    );
    // Moteur d'images indisponible : message qui dit quoi faire.
    const savedFake = process.env.HUB_FAKE_IMAGE;
    delete process.env.HUB_FAKE_IMAGE;
    const comfyNow = (await providers()).find((p) => p.id === 'comfyui');
    if (comfyNow && !comfyNow.available) {
      const noImg = await ask(hcv.id, '/image un chat');
      check('HC /image sans moteur d’images prêt : message qui explique quoi faire', noImg.tasks.length === 0 && /moteur d.images n.est pas prêt/.test(noImg.reply?.content ?? '') && /Réglages/.test(noImg.reply?.content ?? ''), noImg.reply?.content);
    } else {
      console.log('FAKECLAUDE HC /image sans moteur : non testé (un vrai ComfyUI est installé et prêt sur ce PC)');
    }
    if (savedFake !== undefined) process.env.HUB_FAKE_IMAGE = savedFake;
    await providers();
  }

  // ---------- F. Erreurs : messages en français ----------
  {
    const c = await newConv('FC · erreurs');
    const cases: [string, RegExp][] = [
      ['notloggedin', /n'est pas connecté à un compte Claude/],
      ['oauth', /connexion de Claude Code à ton compte a expiré/],
      ['crash', /^Claude s'est arrêté \(code 3\)\. Error: plantage simulé/],
      ['usage-limit', /Limite d'utilisation de Claude atteinte/],
    ];
    for (const [kw, re] of cases) {
      const [t] = await waitDone(await send(c.id, `[fake:${kw}] test`));
      check(`F erreur ${kw} : message en français`, t?.status === 'error' && re.test(t.error ?? ''), { status: t?.status, error: t?.error });
      const ui = await lastTurn('FC · erreurs');
      check(`F erreur ${kw} : bulle d'erreur affichée`, ui.error && re.test(ui.text.replace(/^⚠️\s*/, '')), ui.text.slice(0, 200));
    }
    await shot('fc-06-erreurs');
    const lim = (await js('window.hub.getLimits()'))?.providers?.claude?.windows ?? [];
    check('F usage-limit : limite 5 h affichée à 100 %', lim[0]?.usedPct === 100, lim);

    // Compte non connecté : « auth status » → loggedIn false → Claude indisponible, envoi refusé clairement.
    process.env.HUB_FAKE_CLAUDE_AUTH = 'loggedout';
    const p1 = (await providers()).find((p) => p.id === 'claude');
    check('F non connecté (auth status) : Claude indisponible avec explication', p1?.available === false && /NON CONNECTÉ/.test(p1.detail), p1?.detail);
    const refused = await js(`window.hub.sendMessage(${JSON.stringify(c.id)}, 'test').then(() => 'envoyé', (e) => String(e && e.message || e))`);
    check('F non connecté : envoi refusé avec un message en français', /indisponible|Aucune des IA/.test(refused), refused);
    await select('FC · erreurs');
    const toastUi = await js(`(async () => {
      ${dialogHook(true)};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const input = document.getElementById('prompt');
      input.focus();
      input.value = 'test du message d erreur';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await sleep(900);
      const read = () => [...document.querySelectorAll('#toast-stack .toast')].map((t) => ({ text: t.textContent, cls: t.className, role: t.getAttribute('role') }));
      const shown = read();
      const stack = document.getElementById('toast-stack');
      const live = { role: stack?.getAttribute('role'), aria: stack?.getAttribute('aria-live') };
      const color = shown.length ? getComputedStyle(document.querySelector('#toast-stack .toast')).color : '';
      return { shown, live, color, native: window.__native, saved: input.value };
    })()`);
    await shot('fc-toast-erreur');
    const toastClosed = await js(`(async () => {
      document.querySelector('#toast-stack .toast')?.click();
      await new Promise((r) => setTimeout(r, 500));
      return document.querySelectorAll('#toast-stack .toast').length;
    })()`);
    check(
      'F message d’erreur : un toast rouge (role=alert, zone aria-live) apparaît dans la page, aucune alerte du système, le texte tapé est gardé, un clic le ferme',
      toastUi?.shown?.length === 1 && /toast-error/.test(toastUi.shown[0].cls) && toastUi.shown[0].role === 'alert' && /indisponible|Aucune des IA/.test(toastUi.shown[0].text) &&
        toastUi?.live?.aria === 'polite' && toastUi?.live?.role === 'status' && toastUi?.native?.length === 0 && toastUi?.saved === 'test du message d erreur' && toastClosed === 0,
      { toastUi, toastClosed },
    );
    process.env.HUB_FAKE_CLAUDE_AUTH = 'old';
    const p2 = (await providers()).find((p) => p.id === 'claude');
    check('F ancienne version sans « auth status » : Claude reste disponible', p2?.available === true, p2?.detail);
    delete process.env.HUB_FAKE_CLAUDE_AUTH;
    await providers();
  }

  // ---------- G. Annulation d'une longue réponse : aucun process orphelin ----------
  {
    const c = await newConv('FC · annulation');
    await select('FC · annulation');
    const [id] = await send(c.id, '[fake:long] raconte longuement');
    let grand: any;
    for (let i = 0; i < 60; i++) {
      await wait(250);
      const t = (await tasks()).find((x) => x.id === id);
      grand = readLog().filter((e) => e.event === 'long').pop();
      if (grand && (t?.output?.length ?? 0) > 40) break;
    }
    const fake = logFor().filter((e) => e.scenario === 'long').pop();
    check('G annulation : réponse en cours de streaming avant l’arrêt', !!grand && alive(fake?.pid) && alive(grand?.grandchildPid), { fake: fake?.pid, grandchild: grand?.grandchildPid });
    await js(`document.getElementById('stop-btn').click()`); // vrai bouton ■ du composer
    const [t] = await waitDone([id], 30);
    let gone = false;
    for (let i = 0; i < 20 && !gone; i++) {
      await wait(250);
      gone = !alive(grand?.grandchildPid);
    }
    check('G annulation : tâche « annulée »', t?.status === 'cancelled', { status: t?.status, error: t?.error });
    // Arrêter interrompt le tour (control_request « interrupt ») : ses outils s'arrêtent, la session reste ouverte.
    check('G annulation : tour interrompu, son sous-process arrêté, session Claude gardée ouverte', gone && alive(fake?.pid) && readLog().some((e) => e.event === 'interrupt' && e.during), { fake: fake?.pid, fakeAlive: alive(fake?.pid), grandchild: grand?.grandchildPid, grandAlive: alive(grand?.grandchildPid) });
    const ui = await lastTurn('FC · annulation');
    check('G annulation : bulle « réponse annulée » avec le texte déjà reçu', /réponse annulée/.test(ui.text) && ui.text.includes(SIGNATURE), ui.text.slice(0, 200));
    await shot('fc-07-annulation');
  }

  // ---------- CP. Zone de saisie façon Claude Desktop ----------
  // Champ unique (flèche d'envoi et ■ intégrés à droite), ligne d'outils dessous (« + », dictée, avertissement, IA, effort).
  {
    const c = await newConv('FC · zone de saisie');
    await select('FC · zone de saisie');
    await wait(300);
    const crop = async (name: string) => {
      const r = await js(`(() => { const b = document.getElementById('composer').getBoundingClientRect(); return { x: Math.max(0, Math.floor(b.x)), y: Math.max(0, Math.floor(b.y) - 340), width: Math.ceil(b.width), height: Math.ceil(b.height) + 340 }; })()`);
      writeFileSync(join(outDir, `${name}-zoom.png`), (await win.webContents.capturePage(r)).toPNG());
    };
    /** Géométrie de la zone : tout doit tenir dans le champ / la ligne d'outils, sans chevauchement ni coupure. */
    const layout = () =>
      js(`(() => {
        const $ = (id) => document.getElementById(id);
        const r = (el) => { const b = el?.getBoundingClientRect(); return b && b.width ? { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom), w: Math.round(b.width) } : null; };
        const field = document.querySelector('.composer-field');
        const tools = document.querySelector('.composer-tools');
        const inner = document.querySelector('.composer-inner');
        const left = document.querySelector('.ct-left'), note = document.querySelector('.ct-note'), right = document.querySelector('.ct-right');
        const visible = (el) => !!el && el.getClientRects().length > 0;
        // Texte coupé dans la ligne d'outils (le sélecteur d'IA est vérifié à part : il a le droit d'être tronqué « … » s'il est très long).
        const clipped = [...document.querySelectorAll('.composer-tools button')].filter((b) => visible(b) && b.scrollWidth > b.clientWidth + 1 && b.id !== 'ai-picker-btn').map((b) => b.id || b.className);
        const badgeEl = document.querySelector('#send-btn .cf-badge');
        const pk = $('ai-picker-btn');
        return {
          vw: window.innerWidth, vh: window.innerHeight,
          field: r(field), tools: r(tools), inner: r(inner), ta: r($('prompt')),
          send: r($('send-btn')), stop: r($('stop-btn')), plus: r($('plus-btn')), mic: r($('mic-btn')), chevron: r($('mic-opts-btn')),
          left: r(left), note: r(note), right: r(right), picker: r(pk), effort: r($('effort-btn')), badge: visible(badgeEl) ? r(badgeEl) : null,
          sendInField: field.contains($('send-btn')), stopInField: field.contains($('stop-btn')),
          plusInLeft: left.contains($('plus-btn')) && left.contains($('mic-btn')),
          pickerInRight: right.contains(pk) && right.contains($('effort-btn')),
          attachInMenu: $('plus-menu').contains($('attach-btn')) && $('plus-menu').contains($('kn-toggle')) && $('plus-menu').contains($('bg-toggle')),
          noteText: note.textContent.trim(),
          pickerText: pk.textContent.trim(), pickerFull: pk.scrollWidth <= pk.clientWidth + 1,
          effortText: $('effort-btn').textContent.trim(), effortShown: visible($('effort-btn')),
          stopShown: visible($('stop-btn')), sendLabel: $('send-btn').getAttribute('aria-label'), sendQueue: $('send-btn').classList.contains('queue'),
          labels: ['send-btn', 'stop-btn', 'plus-btn', 'mic-btn', 'mic-opts-btn'].filter((id) => !$(id).getAttribute('aria-label') || !$(id).title),
          clipped,
        };
      })()`);
    /** Rien ne déborde ni ne se chevauche (ligne d'outils : gauche | texte | droite, tout dans la largeur du champ). */
    const tidy = (g: any) =>
      !!g.field && !!g.tools && g.field.r <= g.vw && g.tools.r <= g.inner.r + 1 && g.tools.l >= g.inner.l - 1 && g.tools.t >= g.field.b - 1 &&
      g.left.r <= g.note.l + 1 && g.note.r <= g.right.l + 1 && g.right.r <= g.field.r + 1 && g.send.r <= g.field.r && g.send.l > g.ta.r - 2 &&
      g.field.b <= g.vh && g.tools.b <= g.vh && g.clipped.length === 0 &&
      (!g.stop || (g.stop.l >= g.ta.r - 2 && g.stop.r <= g.send.l)) && (!g.badge || (g.badge.r <= g.field.r && g.badge.t >= g.field.t));

    const g0 = await layout();
    check('CP repos : flèche d’envoi DANS le champ, à droite du texte', g0.sendInField && g0.send.l >= g0.ta.r - 2 && g0.send.r <= g0.field.r, { send: g0.send, ta: g0.ta, field: g0.field });
    check('CP repos : ■ Arrêter dans le champ mais caché hors réponse', g0.stopInField && !g0.stopShown && g0.sendLabel === 'Envoyer', g0);
    check('CP repos : champ plus haut qu’une ligne', g0.ta.b - g0.ta.t >= 44, g0.ta);
    check('CP ligne d’outils sous le champ : « + » et micro à gauche, IA et effort à droite', g0.plusInLeft && g0.pickerInRight && g0.tools.t >= g0.field.b - 1 && g0.plus.l < g0.note.l && g0.picker.l > g0.note.r - 1, { plus: g0.plus, note: g0.note, picker: g0.picker });
    check('CP texte central gris', /se tromper/.test(g0.noteText) && g0.note.l > g0.left.r - 1 && g0.note.r < g0.right.l + 1, g0.noteText);
    check('CP sélecteur d’IA en texte (« Claude… ») et effort (« Auto ») visibles avec Claude', /^Claude/.test(g0.pickerText) && g0.pickerFull && g0.effortShown && g0.effortText === 'Auto', { picker: g0.pickerText, effort: g0.effortText });
    check('CP boutons icônes : infobulle + aria-label', g0.labels.length === 0, g0.labels);
    check('CP Joindre / Base de connaissances / Fond transparent rangés dans le menu « + »', g0.attachInMenu);
    check('CP repos (1400 px) : rien ne déborde, ne se chevauche ni n’est coupé', tidy(g0), g0);
    await shot('saisie-repos');
    await crop('saisie-repos');

    // Menu « + » : Joindre, Base de connaissances (l'activation se reflète dans le menu, la pastille et la base).
    const plus = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (id) => document.getElementById(id);
      $('plus-btn').click();
      await sleep(300);
      const menu = $('plus-menu');
      const open = !menu.classList.contains('hidden') && $('plus-btn').getAttribute('aria-expanded') === 'true';
      const items = [...menu.querySelectorAll('.plus-item')].filter((b) => b.getClientRects().length).map((b) => b.querySelector('b')?.textContent);
      const mr = menu.getBoundingClientRect();
      const inWindow = mr.left >= 0 && mr.top >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight;
      $('kn-toggle').click();
      await sleep(700);
      const conv = (await window.hub.listConversations()).find((c) => c.id === ${JSON.stringify(c.id)});
      return {
        open, items, inWindow,
        stillOpen: !menu.classList.contains('hidden'),
        saved: conv?.useKnowledge === true,
        active: $('kn-toggle').classList.contains('active') && $('kn-toggle').getAttribute('aria-checked') === 'true',
        state: $('kn-toggle').querySelector('.pi-state')?.textContent,
        dot: !$('plus-btn').querySelector('.plus-dot').classList.contains('hidden'),
        plusTitle: $('plus-btn').title,
      };
    })()`);
    check('CP menu « + » ouvert (dans la fenêtre) : Joindre des fichiers + Base de connaissances', plus.open && plus.inWindow && plus.items.some((t: string) => /Joindre/.test(t)) && plus.items.some((t: string) => /Base de connaissances/.test(t)), plus);
    check('CP base de connaissances activée depuis le menu : enregistrée, interrupteur, pastille sur le « + »', plus.saved && plus.active && plus.dot && /Activée/.test(plus.state) && /activée/.test(plus.plusTitle) && plus.stillOpen, plus);
    await shot('saisie-menu-plus');
    await crop('saisie-menu-plus');
    const plusOff = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (id) => document.getElementById(id);
      $('kn-toggle').click();
      await sleep(700);
      const conv = (await window.hub.listConversations()).find((c) => c.id === ${JSON.stringify(c.id)});
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(250);
      return { off: conv?.useKnowledge === false && !$('kn-toggle').classList.contains('active'), dot: !$('plus-btn').querySelector('.plus-dot').classList.contains('hidden'), closed: $('plus-menu').classList.contains('hidden') };
    })()`);
    check('CP base de connaissances désactivée, pastille retirée, Échap referme le menu « + »', plusOff.off && !plusOff.dot && plusOff.closed, plusOff);

    // Sélecteurs à droite : IA puis effort, chacun ouvre son menu existant.
    const pick = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (id) => document.getElementById(id);
      $('ai-picker-btn').click();
      await sleep(300);
      const ai = !$('ai-menu').classList.contains('hidden') && document.querySelectorAll('#ai-menu .ai-check').length > 0;
      const am = $('ai-menu').getBoundingClientRect();
      const aiIn = am.left >= 0 && am.top >= 0 && am.right <= window.innerWidth;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(250);
      const aiClosed = $('ai-menu').classList.contains('hidden');
      $('effort-btn').click();
      await sleep(300);
      const effort = !$('effort-menu').classList.contains('hidden') && document.querySelectorAll('#effort-menu .effort-row').length === 6;
      const em = $('effort-menu').getBoundingClientRect();
      const effortIn = em.left >= 0 && em.top >= 0 && em.right <= window.innerWidth;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(250);
      return { ai, aiIn, aiClosed, effort, effortIn, effortClosed: $('effort-menu').classList.contains('hidden') };
    })()`);
    check('CP sélecteur d’IA (à droite) : ouvre le menu des IA, Échap le referme', pick.ai && pick.aiIn && pick.aiClosed, pick);
    check('CP effort (à droite) : ouvre le menu d’effort (6 niveaux), Échap le referme', pick.effort && pick.effortIn && pick.effortClosed, pick);

    // Maj+Entrée ne part pas ; Entrée envoie (vraie touche dans le champ) → réponse en cours : ■ visible + flèche « en attente ».
    const keys = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const p = document.getElementById('prompt');
      p.focus();
      p.value = '[fake:long] zone de saisie : Entrée envoie';
      p.dispatchEvent(new Event('input'));
      p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      await sleep(400);
      const keptAfterShift = p.value.includes('Entrée envoie');
      p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await sleep(900);
      return { keptAfterShift, cleared: p.value === '' };
    })()`);
    let running: any;
    for (let i = 0; i < 40; i++) {
      await wait(250);
      running = await layout();
      if (running.stopShown) break;
    }
    const sentConv = await conv(c.id);
    const userMsg = (sentConv?.messages ?? []).filter((m: any) => m.role === 'user').pop();
    check('CP Maj+Entrée n’envoie pas, Entrée envoie (champ vidé, message dans la discussion)', keys.keptAfterShift && keys.cleared && /Entrée envoie/.test(userMsg?.text ?? userMsg?.content ?? ''), { keys, user: userMsg?.text ?? userMsg?.content });
    check('CP réponse en cours : ■ visible dans le champ, à gauche de la flèche « Mettre en attente »', running.stopShown && running.stopInField && running.stop.r <= running.send.l && running.sendQueue && running.sendLabel === 'Mettre en attente', running);
    check('CP réponse en cours : sablier « en attente » sur la flèche, dans le champ', !!running.badge && running.badge.r <= running.field.r && running.badge.t >= running.field.t, running.badge);
    check('CP réponse en cours : rien ne déborde ni ne se chevauche', tidy(running), running);
    await wait(500);
    await shot('saisie-reponse');
    await crop('saisie-reponse');

    // Largeur 1280 px (réponse toujours en cours) : la ligne d'outils tient, rien n'est coupé.
    const size = win.getSize();
    win.setSize(1280, size[1]);
    await wait(700);
    const g1280 = await layout();
    // (fenêtre sans cadre : innerWidth = largeur de la fenêtre + ~16 px, comme 1400 → 1416 plus haut)
    check('CP 1280 px : champ et ligne d’outils sans débordement ni chevauchement', win.getSize()[0] === 1280 && g1280.vw < g0.vw && tidy(g1280) && g1280.pickerFull, { fenetre: win.getSize()[0], ...g1280 });
    await shot('saisie-reponse-1280');
    await js(`(async () => { document.getElementById('plus-btn').click(); await new Promise((r) => setTimeout(r, 300)); })()`);
    const menu1280 = await js(`(() => { const m = document.getElementById('plus-menu').getBoundingClientRect(); return { l: m.left, t: m.top, r: m.right, vw: window.innerWidth, open: !document.getElementById('plus-menu').classList.contains('hidden') }; })()`);
    check('CP 1280 px : menu « + » entièrement visible', menu1280.open && menu1280.l >= 0 && menu1280.t >= 0 && menu1280.r <= menu1280.vw, menu1280);
    await shot('saisie-menu-plus-1280');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);

    // ■ arrête vraiment la réponse ; il disparaît ensuite et la flèche redevient « Envoyer ».
    const runningTask = (await tasks()).find((t) => t.conversationId === c.id && (t.status === 'running' || t.status === 'queued'));
    await js(`document.getElementById('stop-btn').click()`);
    const [stopped] = runningTask ? await waitDone([runningTask.id], 30) : [undefined];
    await wait(500);
    const after = await layout();
    check('CP ■ arrête la réponse (tâche annulée), puis disparaît ; flèche « Envoyer »', stopped?.status === 'cancelled' && !after.stopShown && after.sendLabel === 'Envoyer' && !after.sendQueue, { status: stopped?.status, stopShown: after.stopShown, send: after.sendLabel });
    win.setSize(size[0], size[1]);
    await wait(500);
  }

  // ---------- Synthèse vidéo par Claude Haiku (option) : appel ponctuel sans outil, passe 2 seulement ----------
  {
    const { ClaudeProvider } = await import('./providers/claude');
    const { claudeSynthesizer } = await import('./video-synth-claude');
    process.env.HUB_FAKE_CLAUDE_SCENARIO = 'video-synth';
    const before = readLog().filter((e) => e.event === 'start').length;
    const synth = claudeSynthesizer(() => new ClaudeProvider(() => ''), () => join(outDir, 'workspace'));
    const r = await synth({ system: 'Consigne de test', prompt: 'Écris EXACTEMENT les sections demandées.', signal: AbortSignal.timeout(60000), timeoutMs: 60000 });
    delete process.env.HUB_FAKE_CLAUDE_SCENARIO;
    const starts = readLog().filter((e) => e.event === 'start').slice(before);
    const args = starts[0]?.args ?? {};
    check('VS synthèse Claude Haiku : un appel ponctuel, modèle haiku, sans outil ni MCP ni session gardée, réponse reçue', starts.length === 1 && args.model === 'haiku' && args.tools?.[0] === '' && args.strictMcp === true && args.noPersist === true && /## En 5 lignes/.test(r.text), { n: starts.length, args, text: r.text.slice(0, 80) });
  }

  // ---------- Bilan : aucun faux Claude encore vivant ----------
  // (sessions persistantes : ouvertes jusqu'à l'arrêt du hub — on les ferme comme le ferait l'arrêt)
  await js(`(async () => { for (const c of await window.hub.listConversations()) await window.hub.closeClaudeSession(c.id); })()`);
  await wait(2500);
  const leftovers = logFor()
    .map((e) => e.pid)
    .filter((pid) => alive(pid));
  check('Bilan : aucun process du faux Claude encore en vie', leftovers.length === 0, leftovers);
  const calls = logFor().length;
  writeFileSync(join(outDir, 'fakeclaude-rapport.json'), JSON.stringify({ calls, checks }, null, 2), 'utf8');
  const failed = checks.filter((c) => !c.ok);
  console.log(`FAKECLAUDE Bilan : ${checks.length - failed.length}/${checks.length} vérifications OK, ${calls} appels au faux Claude (0 au vrai).`);
  if (failed.length) throw new Error(`${failed.length} vérification(s) en échec : ${failed.map((f) => f.name).join(' ; ')}`);
}
