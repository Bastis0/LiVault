// The one place where the real Tauri runtime is wired in: App code only ever
// uses the injected InvokeFn, so tests and (later) the web build stay free of
// the Tauri API. Command names and argument keys here follow the Rust command
// snake_case names, which Tauri 2 exposes verbatim for single-word arguments.
import { invoke } from '@tauri-apps/api/core';
import type { InvokeFn } from './bridge';

// These open a file picker or the browser. On a phone that sends the app to the background,
// which the app lock must not take for leaving it.
const OWN_DIALOGS = /^(backup_pick_\w+|backup_export|backup_restore|save_attachment_as|update_open_download)$/;
const ownDialogListeners = new Set<() => () => void>();

/**
 * Calls back when the app is about to open a file picker or the browser. The listener returns
 * what to call when the command is through.
 */
export function onOwnDialog(listener: () => () => void): () => void {
  // File inputs and links never pass through a command.
  const onClick = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest('input[type=file], a[href]')) listener()();
  };
  ownDialogListeners.add(listener);
  window.addEventListener('click', onClick, true);
  return () => {
    ownDialogListeners.delete(listener);
    window.removeEventListener('click', onClick, true);
  };
}

/** Invoke function wired to the Tauri command runtime. */
export const tauriInvoke: InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => {
  if (!OWN_DIALOGS.test(cmd)) return invoke<T>(cmd, args);
  const finished = [...ownDialogListeners].map((listener) => listener());
  return invoke<T>(cmd, args).finally(() => finished.forEach((done) => done()));
};
