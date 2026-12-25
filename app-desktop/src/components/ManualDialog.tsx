// Built-in handbooks: opens the manuals (Anwender/Administrator) with the
// markdown bundled at build time (?raw). Single source for all apps:
// app/src/assets/handbooks (the server package ships only app/).
// Own overlay pattern (no ui library), back-close hook for Android.
import { useBackClose } from '../lib/useBackClose';
import { backdropClose } from '../lib/backdrop';
import { renderMarkdown } from '../lib/md';
import anwenderRaw from '../../../app/src/assets/handbooks/ANWENDERHANDBUCH.md?raw';

interface ManualDialogProps {
  onClosed: () => void;
}

export function ManualDialog({ onClosed }: ManualDialogProps) {
  useBackClose((): boolean => {
    onClosed();
    return true;
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      {...backdropClose(onClosed)}
    >
      <div className="flex max-h-full w-full max-w-3xl flex-col overflow-y-auto rounded-lg bg-shell-bg shadow-xl">
        <div className="flex items-center justify-between border-b border-line bg-shell-surface px-6 py-3">
          <h2 className="text-base font-semibold text-brand-dark">Handbuch</h2>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <article>{renderMarkdown(anwenderRaw)}</article>
        </div>
      </div>
    </div>
  );
}
