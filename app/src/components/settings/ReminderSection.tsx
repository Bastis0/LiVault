import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import { api, type ReminderSettings } from '@/lib/api';
import { LeadPicker } from './LeadPicker';
import { Section } from './Section';

/** Reminder mails of the signed-in user; off until they turn them on. */
export function ReminderSection() {
  const [saved, setSaved] = useState<ReminderSettings | null>(null);
  const [draft, setDraft] = useState<ReminderSettings | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.getReminders().then((r) => { setSaved(r); setDraft(r); }).catch(() => {});
  }, []);

  if (!saved || !draft) return null;
  const set = (change: Partial<ReminderSettings>) => setDraft({ ...draft, ...change });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);

  const save = async () => {
    setSaving(true);
    try {
      const next = await api.saveReminders({ enabled: draft.enabled, leads: draft.leads, shared: draft.shared, email: draft.email });
      setSaved(next);
      setDraft(next);
      toast.success(next.enabled ? 'Erinnerung eingeschaltet' : 'Erinnerung gespeichert');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Speichern fehlgeschlagen');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section title="Persönliche Erinnerung" text="Zusätzlich zum zentralen Postfach des Servers: eine Mail an dich, bevor Lizenzen ablaufen. Sie enthält Name, Hersteller und Datum, nie Schlüssel oder Kennwörter.">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {!saved.available && (
          <p role="status" className="rounded-md border border-line-strong bg-shell-surface px-4 py-3 text-sm">
            Der Mailversand ist auf diesem Server nicht eingerichtet. Das macht ein Administrator unter Einstellungen, E-Mail.
          </p>
        )}
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="reminder-enabled" className="min-w-0 cursor-pointer">
            <span className="block font-medium">Erinnerung schicken</span>
            {saved.available && <span className="block text-sm text-gray-600">Täglich um {saved.time} Uhr, wenn etwas ansteht</span>}
          </label>
          <Switch id="reminder-enabled" checked={draft.enabled} disabled={!saved.available && !draft.enabled} onCheckedChange={(enabled) => set({ enabled })} />
        </div>
        {draft.enabled && (
          <>
            <div>
              <label htmlFor="reminder-email" className="mb-1 block text-sm text-gray-600">Empfängeradresse{saved.canChangeEmail && ' (Pflichtfeld)'}</label>
              <Input id="reminder-email" type="email" autoComplete="email" required readOnly={!saved.canChangeEmail} placeholder="name@example.org" value={draft.email} onChange={(e) => set({ email: e.target.value })} className="h-10 bg-white" />
              {!saved.canChangeEmail && <p className="mt-1 text-sm text-gray-600">Adresse deines Kontos. Ändern kann sie ein Administrator unter Benutzer.</p>}
            </div>
            <LeadPicker value={draft.leads} saved={saved.leads} onChange={(leads) => set({ leads })} />
            <label className="flex min-h-11 cursor-pointer items-center gap-2 sm:min-h-9">
              <Checkbox checked={draft.shared} onCheckedChange={(on) => set({ shared: on === true })} />
              Auch Einträge, die mit mir geteilt sind oder keinem Benutzer gehören
            </label>
          </>
        )}
        {dirty && (
          <Button type="submit" disabled={saving || draft.leads.length === 0} className="h-10 bg-brand hover:bg-brand-dark">
            {saving ? 'Speichert...' : 'Erinnerung speichern'}
          </Button>
        )}
      </form>
    </Section>
  );
}
