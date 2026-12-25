import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import { api, type BulkFields } from '@/lib/api';
import { LICENSE_TYPES } from '@/shared/fields';

interface BulkEditDialogProps {
  open: boolean;
  ids: number[];
  onClose: () => void;
  onDone: () => void;
}

const FIELDS: { key: keyof BulkFields; label: string }[] = [
  { key: 'vendor', label: 'Hersteller' },
  { key: 'category', label: 'Kategorie' },
  { key: 'license_type', label: 'Lizenzart' },
];
const EMPTY: Required<BulkFields> = { vendor: '', category: '', license_type: '' };
const countText = (n: number) => (n === 1 ? '1 Eintrag' : `${n} Einträge`);

/** Sets vendor, category or license type for all marked entries at once. */
export function BulkEditDialog({ open, ids, onClose, onDone }: BulkEditDialogProps) {
  const [values, setValues] = useState(EMPTY);
  const [chosen, setChosen] = useState<Set<keyof BulkFields>>(new Set());
  const [suggestions, setSuggestions] = useState<{ vendor: string[]; category: string[] }>({ vendor: [], category: [] });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setValues(EMPTY);
    setChosen(new Set());
    Promise.all([api.getVendors(), api.getCategories()])
      .then(([vendor, category]) => setSuggestions({ vendor, category }))
      .catch(() => {});
  }, [open]);

  const choose = (key: keyof BulkFields, on: boolean) => setChosen((prev) => {
    const next = new Set(prev);
    if (on) next.add(key);
    else next.delete(key);
    return next;
  });
  const change = (key: keyof BulkFields, value: string) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    choose(key, true);
  };

  const cleared = FIELDS.filter((f) => chosen.has(f.key) && values[f.key].trim() === '').map((f) => f.label);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const fields = Object.fromEntries([...chosen].map((key) => [key, values[key].trim()]));
      const { count, skipped } = await api.bulkEdit(ids, fields);
      toast.success(skipped > 0
        ? `${countText(count)} geändert, ${skipped} ohne Schreibrecht übersprungen`
        : `${countText(count)} geändert`);
      onDone();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Ändern fehlgeschlagen');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{countText(ids.length)} bearbeiten</DialogTitle>
          <DialogDescription>
            Nur angehakte Felder werden geändert, und zwar bei allen markierten Einträgen.
          </DialogDescription>
        </DialogHeader>
        <form id="bulk-form" onSubmit={save} className="space-y-4">
          {FIELDS.map(({ key, label }) => (
            <div key={key} className="flex items-center gap-3">
              <Checkbox id={`bulk-use-${key}`} aria-label={`${label} ändern`} checked={chosen.has(key)} onCheckedChange={(on) => choose(key, on === true)} />
              <Label htmlFor={`bulk-${key}`} className="w-24 shrink-0">{label}</Label>
              {key === 'license_type' ? (
                <select
                  id={`bulk-${key}`}
                  value={values[key]}
                  onChange={(e) => change(key, e.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">Ohne Angabe</option>
                  {LICENSE_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label} ({t.hint})</option>)}
                </select>
              ) : (
                <>
                  <Input id={`bulk-${key}`} list={`bulk-list-${key}`} value={values[key]} onChange={(e) => change(key, e.target.value)} />
                  <datalist id={`bulk-list-${key}`}>
                    {suggestions[key].map((v) => <option key={v} value={v} />)}
                  </datalist>
                </>
              )}
            </div>
          ))}
          <p role="status" className="min-h-5 text-sm text-orange-700">
            {cleared.length > 0 && `Wird geleert: ${cleared.join(', ')}`}
          </p>
        </form>
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Abbrechen</Button>
          <Button type="submit" form="bulk-form" disabled={saving || chosen.size === 0} className="bg-brand text-white hover:bg-brand-dark">
            {saving ? 'Wird geändert...' : 'Übernehmen'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
