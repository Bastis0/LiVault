// Makes the Android back button (and the browser back gesture) close an open
// dialog or menu instead of leaving the app.
//
// While the calling component is mounted it owns one history entry. The Android
// shell navigates back in the WebView history as long as one exists, so the
// press arrives here as `popstate`. The entry is put back first and the close
// handler runs afterwards: if the handler declines (for example the "discard
// unsaved changes?" question is answered with "no"), the dialog stays open and
// still has its entry for the next press. If the dialog closes, the cleanup
// removes the entry again.
import { useEffect, useRef } from 'react';

// Open dialogs/menus, innermost last: one back press must only reach the top one.
const openStack: string[] = [];

// Closing a dialog hands its history entry back with history.back(), which later arrives as a
// popstate of its own. That event must not reach another dialog that was opened in the meantime
// (menu -> settings: the menu's back() would otherwise close the freshly opened settings).
// This listener is registered before any dialog's and swallows exactly those events.
let ownPops = 0;
window.addEventListener(
  'popstate',
  (e) => {
    if (ownPops > 0) {
      ownPops -= 1;
      e.stopImmediatePropagation();
    }
  },
  true,
);

export function useBackClose(onBack: () => void): void {
  const handler = useRef(onBack);
  handler.current = onBack;

  useEffect(() => {
    const token = Math.random().toString(36).slice(2);
    window.history.pushState({ lvBack: token }, '');
    openStack.push(token);

    const onPop = () => {
      if (openStack[openStack.length - 1] !== token) return;
      window.history.pushState({ lvBack: token }, '');
      handler.current();
    };
    window.addEventListener('popstate', onPop);

    return () => {
      window.removeEventListener('popstate', onPop);
      const at = openStack.lastIndexOf(token);
      if (at >= 0) openStack.splice(at, 1);
      if (window.history.state?.lvBack === token) {
        ownPops += 1;
        window.history.back();
      }
    };
  }, []);
}
