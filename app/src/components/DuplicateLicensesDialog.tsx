import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Copy, RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { toast } from 'sonner';

type DuplicateLicense = {
  id: number;
  description?: string;
  product?: string;
  registered_name?: string;
  email?: string;
  license_key?: string;
  status?: string;
  is_archived?: number;
  created_at?: string;
};

type DuplicateGroup = {
  license_key: string;
  items: DuplicateLicense[];
};

interface DuplicateLicensesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const STATUS: Record<string, string> = { active: 'Aktiv', expired: 'Abgelaufen', pending: 'Ausstehend' };

export function DuplicateLicensesDialog({ open, onOpenChange }: DuplicateLicensesDialogProps) {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Record<string, { masterId: number; selectedIds: number[] }>>({});
  const [isLoading, setIsLoading] = useState(false);

  const initSelection = (data: DuplicateGroup[]) => {
    const next: Record<string, { masterId: number; selectedIds: number[] }> = {};
    data.forEach((g) => {
      const ids = g.items.map(i => i.id);
      const masterId = ids[0];
      next[g.license_key] = {
        masterId,
        selectedIds: ids.filter(id => id !== masterId)
      };
    });
    setSelection(next);
  };

  const load = async () => {
    try {
      setIsLoading(true);
      const data = await api.getDuplicateLicenses();
      setGroups(data);
      initSelection(data);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Duplikate konnten nicht geladen werden');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      load();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Laedt absichtlich nur bei Oeffnen bzw. Wechsel der Steuerkriterien, nicht bei jedem Render
  }, [open]);

  const handleMasterChange = (key: string, newMasterId: number) => {
    setSelection(prev => {
      const current = prev[key];
      if (!current) return prev;
      let nextSelected = current.selectedIds.filter(id => id !== newMasterId);
      if (current.masterId && current.masterId !== newMasterId && !nextSelected.includes(current.masterId)) {
        nextSelected = [...nextSelected, current.masterId];
      }
      return { ...prev, [key]: { masterId: newMasterId, selectedIds: nextSelected } };
    });
  };

  const toggleSelected = (key: string, id: number) => {
    setSelection(prev => {
      const current = prev[key];
      if (!current || current.masterId === id) return prev;
      const exists = current.selectedIds.includes(id);
      const selectedIds = exists
        ? current.selectedIds.filter(x => x !== id)
        : [...current.selectedIds, id];
      return { ...prev, [key]: { ...current, selectedIds } };
    });
  };

  const handleMerge = async (key: string) => {
    const sel = selection[key];
    if (!sel || sel.selectedIds.length === 0) {
      toast.error('Bitte mindestens einen Eintrag zum Zusammenführen wählen');
      return;
    }
    if (!confirm(`Duplikate zusammenführen? (${sel.selectedIds.length} Einträge werden in ${sel.masterId} übernommen)`)) return;
    try {
      await api.mergeDuplicateLicenses(sel.masterId, sel.selectedIds);
      toast.success('Duplikate zusammengeführt');
      await load();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Zusammenführen fehlgeschlagen');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[88dvh] w-[calc(100vw-1.5rem)] max-w-none flex-col gap-0 overflow-hidden p-0 text-ink sm:max-w-3xl"
        aria-describedby="duplicates-desc"
      >
        <DialogHeader className="border-b border-line px-4 py-4 text-left sm:px-6">
          <DialogTitle className="flex items-center gap-3">
            <Copy className="h-5 w-5 text-brand" />
            Duplikate
          </DialogTitle>
          <DialogDescription id="duplicates-desc" className="text-sm text-gray-600">
            Einträge mit gleichem Lizenzschlüssel. Der gewählte Haupteintrag bleibt, die angehakten werden in ihn übernommen.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-6">
          <span className="text-gray-600">
            {groups.length === 1 ? '1 Gruppe' : `${groups.length} Gruppen`}
          </span>
          <Button variant="outline" onClick={load} disabled={isLoading} className="h-10 border-line-strong">
            <RefreshCw className="h-4 w-4" />
            Aktualisieren
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {groups.length === 0 && (
            <p className="p-8 text-center text-gray-600">{isLoading ? 'Lädt...' : 'Keine Duplikate gefunden'}</p>
          )}
          {groups.map((g) => {
            const sel = selection[g.license_key];
            return (
              <section key={g.license_key} className="border-b border-line last:border-b-0">
                <button
                  type="button"
                  aria-expanded={!collapsed[g.license_key]}
                  onClick={() => setCollapsed(prev => ({ ...prev, [g.license_key]: !prev[g.license_key] }))}
                  className="flex min-h-11 w-full items-center justify-between gap-4 bg-shell-surface px-4 py-2 text-left sm:px-6"
                >
                  <span className="line-clamp-2 font-semibold tabular-nums [overflow-wrap:anywhere]">{g.license_key}</span>
                  <span className="shrink-0 text-sm font-medium text-brand">
                    {collapsed[g.license_key] ? 'Einblenden' : 'Ausblenden'}
                  </span>
                </button>
                {!collapsed[g.license_key] && (
                  <div className="px-4 py-3 sm:px-6">
                    <ul className="divide-y divide-line">
                      {g.items.map((item) => {
                        const name = item.description || 'Ohne Beschreibung';
                        const isMaster = sel?.masterId === item.id;
                        const facts = [item.product, item.registered_name, item.email].filter(Boolean).join(', ');
                        const status = item.status || 'active';
                        return (
                          <li key={item.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-3">
                            <div className="min-w-0 flex-[1_1_14rem]">
                              <p className="truncate font-medium">{name}</p>
                              <p className="truncate text-sm text-gray-600">
                                {[STATUS[status] ?? status, item.is_archived === 1 && 'Archiviert', facts].filter(Boolean).join(', ')}
                              </p>
                            </div>
                            <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                              <input
                                type="radio"
                                name={`master-${g.license_key}`}
                                aria-label={`${name} als Haupteintrag`}
                                checked={isMaster}
                                onChange={() => handleMasterChange(g.license_key, item.id)}
                                className="h-4 w-4 accent-brand"
                              />
                              Haupteintrag
                            </label>
                            <label className={`flex min-h-10 items-center gap-2 text-sm ${isMaster ? 'opacity-40' : 'cursor-pointer'}`}>
                              <input
                                type="checkbox"
                                aria-label={`${name} übernehmen`}
                                checked={sel?.selectedIds.includes(item.id) || false}
                                onChange={() => toggleSelected(g.license_key, item.id)}
                                disabled={isMaster}
                                className="h-4 w-4 accent-brand"
                              />
                              Übernehmen
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                    <Button onClick={() => handleMerge(g.license_key)} className="mt-2 h-10 bg-brand hover:bg-brand-dark">
                      Zusammenführen
                    </Button>
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
