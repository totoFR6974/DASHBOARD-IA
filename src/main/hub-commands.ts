/**
 * Commandes du hub tapées dans une discussion (« / » dans la saisie) : /image, /notes, /agents, /aide (/help).
 * Elles sont exécutées par le hub lui-même, jamais envoyées à Claude, et ne sollicitent aucune IA de la discussion
 * (seul /image appelle le moteur d'images local). Ce fichier ne contient que l'analyse du texte et la mise en forme
 * des réponses : la logique qui touche au hub (bases de notes, moteur d'images, agents) reste dans hub.ts.
 */

export type HubCommand =
  | { kind: 'image'; description: string; detoure: boolean }
  | { kind: 'notes'; question: string }
  | { kind: 'agents' }
  | { kind: 'aide' };

const DETOURE_FLAG = /^--d[ée]tour(?:e|er|é)?$/i;

/** « /image [--detoure] <description> », « /notes <question> », « /agents », « /aide » (ou « /help ») ; null sinon. */
export function parseHubCommand(text: string): HubCommand | null {
  const m = /^\/(image|notes|agents|aide|help)(?:\s+([\s\S]*))?$/i.exec(String(text ?? '').trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  const rest = (m[2] ?? '').trim();
  if (name === 'agents') return { kind: 'agents' };
  if (name === 'aide' || name === 'help') return { kind: 'aide' };
  if (name === 'notes') return { kind: 'notes', question: rest };
  // /image : options « --detoure » au début (ou à la fin), le reste est la description.
  const words = rest ? rest.split(/\s+/) : [];
  let detoure = false;
  while (words.length && DETOURE_FLAG.test(words[0])) {
    detoure = true;
    words.shift();
  }
  while (words.length && DETOURE_FLAG.test(words[words.length - 1])) {
    detoure = true;
    words.pop();
  }
  return { kind: 'image', description: words.join(' ').trim(), detoure };
}

export const IMAGE_USAGE = 'Utilisation : /image [--detoure] <description de l’image>\nExemple : /image un renard roux dans la neige, style aquarelle\nAvec --detoure, l’image est aussi détourée (PNG à fond transparent, l’original est conservé). Une description en anglais donne souvent un meilleur résultat.';
export const NOTES_USAGE = 'Utilisation : /notes <question>\nExemple : /notes comment je règle le four pour une tarte ?\nCherche par le sens dans les notes de la discussion et affiche les passages trouvés avec leur note d’origine (aucune IA n’est sollicitée).';

/** Lignes de /aide : une par commande du hub. */
const HELP_LINES: { usage: string; text: string }[] = [
  { usage: '/image [--detoure] <description>', text: 'génère une image avec le moteur d’images local (--detoure : fond transparent en plus)' },
  { usage: '/notes <question>', text: 'cherche par le sens dans tes notes et montre les passages trouvés, sans IA' },
  { usage: '/agents', text: 'liste les agents du hub et ce que fait chacun' },
  { usage: '/video <lien YouTube> [llm|haiku] [question]', text: 'analyse une vidéo et en fait une fiche légère ; « llm » = synthèse locale, « haiku » = synthèse par Claude Haiku, rien = réglage par défaut (aussi : /analyse)' },
  { usage: '/aide', text: 'affiche cette liste (aussi : /help)' },
];

export function formatHelp(): string {
  const lines = HELP_LINES.map((l) => `- \`${l.usage}\` : ${l.text}`);
  return [
    '**Commandes du hub**',
    '',
    ...lines,
    '',
    'Ces commandes sont traitées par le hub lui-même : elles marchent même sans Claude dans la discussion et ne sont jamais envoyées à une IA (sauf /image, qui appelle le moteur d’images).',
    'Les autres commandes qui commencent par « / » (/compact, /context…) sont celles de Claude Code, proposées quand Claude est dans la discussion.',
  ].join('\n');
}

export interface AgentRow {
  id: string;
  name: string;
  description: string;
  /** IA (et modèle) qui fait tourner l'agent. */
  ia: string;
  available: boolean;
  /** Raison d'indisponibilité, ou précision (« agent manuel »). */
  detail?: string;
  planner?: boolean;
  manual?: boolean;
}

/** Première phrase d'une description d'agent, raccourcie : la liste doit rester lisible. */
export function shortDescription(text: string, max = 160): string {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (one.length <= max) return one;
  const cut = one.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return stop > 60 ? cut.slice(0, stop + 1) : `${cut.replace(/\s+\S*$/, '')}…`;
}

export function formatAgents(rows: AgentRow[]): string {
  if (!rows.length) return 'Aucun agent n’est défini. Ajoute-en dans Réglages › Agents.';
  const lines = rows.map((r) => {
    const tags = [r.planner ? 'planificateur' : '', r.manual ? 'manuel' : '', r.available ? '' : `indisponible${r.detail ? ` : ${r.detail}` : ''}`].filter(Boolean);
    return `- **${r.name}** (\`${r.id}\`, ${r.ia})${tags.length ? ` — ${tags.join(' · ')}` : ''}\n  ${shortDescription(r.description)}`;
  });
  return [`**Agents du hub** (${rows.length})`, '', ...lines, '', 'Réglages › Agents pour les modifier. Un agent peut recevoir une sous-tâche d’un autre agent, ou être utilisé dans un workflow.'].join('\n');
}

export interface NoteHit {
  title: string;
  heading?: string;
  path: string;
  excerpt: string;
  score?: number;
}

/** Texte d'un passage pour l'affichage : espaces compacts, coupé proprement. */
export function excerptText(text: string, max = 420): string {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max).replace(/\s+\S*$/, '')}…` : one;
}

export function formatNotes(question: string, baseName: string, hits: NoteHit[], mode: 'sens' | 'mots', warning?: string): string {
  const head = `**Notes pour « ${excerptText(question, 80)} »** — base « ${baseName} », recherche ${mode === 'sens' ? 'par le sens' : 'par mots-clés'}`;
  const blocks = hits.map((h, i) => {
    const title = h.heading && h.heading !== h.title ? `${h.title} › ${h.heading}` : h.title;
    const score = typeof h.score === 'number' && mode === 'sens' ? ` (proximité ${h.score.toFixed(2)})` : '';
    return `${i + 1}. **${title}** — \`${h.path}\`${score}\n   > ${excerptText(h.excerpt)}`;
  });
  return [head, ...(warning ? ['', warning] : []), '', ...blocks].join('\n');
}
