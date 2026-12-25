// Built-in handbooks: opens the manuals (Anwender/Administrator) with the
// markdown bundled at build time (?raw). app/src/assets/handbooks is the
// single source; the desktop/Android client imports from there as well.
import { useState } from 'react';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { renderMarkdown } from '@/lib/md';
import anwenderRaw from '../assets/handbooks/ANWENDERHANDBUCH.md?raw';
import adminRaw from '../assets/handbooks/ADMINISTRATORHANDBUCH.md?raw';

const anwenderDoc = anwenderRaw;
const adminDoc = adminRaw;

interface ManualDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isAdmin?: boolean;
}

export function ManualDialog({ open, onOpenChange, isAdmin = false }: ManualDialogProps) {
  const [page, setPage] = useState<'anwender' | 'admin'>('anwender');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] w-full max-w-5xl sm:max-w-5xl flex-col">
        <div className="flex items-center justify-between border-b pb-3">
          <h2 className="text-base font-semibold text-brand-dark">Handbuch</h2>
          <div className="flex gap-1">
            {([['anwender', 'Anwender']] as const).map(
              ([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setPage(key)}
                  className={`h-8 rounded-md px-3 text-sm ${
                    page === key
                      ? 'bg-brand-soft font-medium text-center text-stone-800'
                      : 'border border-line-strong bg-white text-center text-stone-600 hover:bg-shell-hover'
                  }`}
                >
                  {label}
                </button>
              ),
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={() => setPage('admin')}
                className={page === 'admin'
                  ? 'bg-brand-soft h-8 rounded-md px-3 text-sm font-medium text-stone-800'
                  : 'h-8 rounded-md border border-line-strong bg-white px-3 text-sm text-stone-600 hover:bg-shell-hover'}
              >
                Administrator
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto pr-2">
          <article className="manual-md [&_h1:first-child]:mt-0">
            {renderMarkdown(page === 'anwender' ? anwenderDoc : adminDoc)}
          </article>
        </div>
      </DialogContent>
    </Dialog>
  );
}