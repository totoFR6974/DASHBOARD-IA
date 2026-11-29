// Aides communes des tests visuels (--smoke=…) pour les messages et questions de l'interface.
// Le hub n'ouvre plus aucune boîte de dialogue du système : les questions sont des fenêtres du hub (`.dlg`) et les
// messages des toasts (`#toast-stack .toast`). Les tests répondent à ces fenêtres, et un piège enregistre tout appel
// à alert / confirm / prompt (il doit rester vide : une boîte du système bloquerait le test à l'écran).

/**
 * Code à exécuter dans la page : répond automatiquement aux fenêtres de question du hub (`answer` = « OK » ou
 * « Annuler ») et note leur texte dans `window.__dlgLog` ; `window.__dlgAnswer` peut changer en cours de test.
 * `window.__native` recueille les appels aux boîtes du système (alert / confirm / prompt), sans les ouvrir.
 */
export function dialogHook(answer = true): string {
  return `(() => {
    window.__dlgLog = window.__dlgLog || [];
    window.__dlgAnswer = ${answer ? 'true' : 'false'};
    window.__native = window.__native || [];
    window.alert = (m) => { window.__native.push('alert: ' + m); };
    window.confirm = (m) => { window.__native.push('confirm: ' + m); return false; };
    window.prompt = (m) => { window.__native.push('prompt: ' + m); return null; };
    if (!window.__dlgObs) {
      window.__dlgObs = new MutationObserver(() => {
        const panel = document.querySelector('.dlg .dlg-panel');
        if (!panel || panel.dataset.seen) return;
        panel.dataset.seen = '1';
        const title = panel.querySelector('.dlg-title')?.textContent ?? '';
        const detail = panel.querySelector('.dlg-detail')?.textContent ?? '';
        window.__dlgLog.push(detail ? title + '\\n' + detail : title);
        setTimeout(() => (window.__dlgAnswer ? panel.querySelector('.dlg-ok') : panel.querySelector('.dlg-cancel'))?.click(), 40);
      });
      window.__dlgObs.observe(document.body, { childList: true, subtree: true });
    }
    return true;
  })()`;
}
