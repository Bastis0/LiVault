import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { api, type MailConfig, type MailInput, type MailSecurity, type MailState } from '@/lib/api';
import { LeadPicker } from './LeadPicker';
import { Section } from './Section';

const FIELD =
  'h-10 w-full rounded-md border border-line-strong bg-white px-3 text-ink focus-visible:border-brand focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand';
const SECURITY: { id: MailSecurity; label: string; port: number }[] = [
  { id: 'starttls', label: 'STARTTLS (meist Port 587)', port: 587 },
  { id: 'tls', label: 'TLS (meist Port 465)', port: 465 },
  { id: 'none', label: 'Unverschlüsselt', port: 25 },
];
const EMPTY: MailConfig = { host: '', port: 587, security: 'starttls', username: '', from: '' };
const DEFAULT_TIME = '08:00';

const errorText = (error: unknown) => (error as { message?: string }).message || 'Unbekannter Fehler';
const formatTime = (iso: string) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function Status({ state, busy, onRetry }: { state: MailState; busy: boolean; onRetry: () => void }) {
  if (!state.enabled) return null;
  return (
    <div className="space-y-3 pb-6">
      {state.error && (
        <div role="alert" className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          {state.failedSince && <p className="font-semibold">Erinnerungsmails kommen seit {formatTime(state.failedSince)} nicht an.</p>}
          <p>{state.error}</p>
          <p className="mt-1">
            {state.nextAttemptAt
              ? `Versuch ${state.attempts} von ${state.maxAttempts}, der nächste folgt um ${formatTime(state.nextAttemptAt)}.`
              : `Nach ${state.maxAttempts} Versuchen aufgehört. Der nächste Versand beginnt zur gewählten Uhrzeit.`}
          </p>
          <Button type="button" variant="outline" disabled={busy} onClick={onRetry} className="mt-3 h-10 border-red-300 bg-white text-red-800 hover:bg-red-100">
            Erneut versuchen
          </Button>
        </div>
      )}
      {state.rejected.length > 0 && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          Der Mailserver lehnt die Adresse ab von: {state.rejected.join(', ')}. Die Zieladresse steht unten, Benutzer ändern ihre eigene unter Mein Konto.
        </p>
      )}
      <p className="text-sm text-gray-600">{state.sentAt ? `Letzter Versand: ${formatTime(state.sentAt)}` : 'Noch keine Erinnerung verschickt.'}</p>
    </div>
  );
}

/** Mail server and time of the daily reminders, for administrators. */
export function MailSettings({ onChanged }: { onChanged: () => void }) {
  const [state, setState] = useState<MailState | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [time, setTime] = useState(DEFAULT_TIME);
  const [zone, setZone] = useState(browserZone);
  const [config, setConfig] = useState<MailConfig>(EMPTY);
  const [password, setPassword] = useState('');
  const [to, setTo] = useState('');
  const [leads, setLeads] = useState<number[]>([]);
  const [busy, setBusy] = useState<'save' | 'test' | 'retry' | null>(null);

  const show = useCallback((next: MailState) => {
    setState(next);
    setEnabled(next.enabled);
    setTo(next.to);
    setLeads(next.leads);
    setTime(next.time);
    setZone(next.zone ?? browserZone());
    setConfig(next.config ?? EMPTY);
    setPassword('');
  }, []);

  useEffect(() => {
    api.getMailState().then(show).catch((error) => toast.error(errorText(error)));
  }, [show]);

  if (!state) return <p className="px-4 pt-3 text-gray-600 sm:px-6">Lädt...</p>;

  const input: MailInput = { config, password: password || undefined };
  const dirty = enabled !== state.enabled || to !== state.to || leads.join() !== state.leads.join() || time !== state.time || (state.zone !== null && zone !== state.zone) ||
    password !== '' || JSON.stringify(config) !== JSON.stringify(state.config ?? EMPTY);
  const zones = [...new Set([zone, state.zone ?? zone, browserZone()])];
  const set = (change: Partial<MailConfig>) => setConfig((c) => ({ ...c, ...change }));

  const run = async (kind: 'save' | 'test' | 'retry') => {
    setBusy(kind);
    try {
      if (kind === 'test') {
        const { to: sentTo } = await api.sendTestMail({ ...input, to });
        toast.success(`Testmail an ${sentTo} verschickt.${dirty ? ' Die Angaben sind noch nicht gespeichert.' : ''}`, { duration: 8000 });
        // It also clears an old failure; edits must stay.
        setState(await api.getMailState());
      } else {
        const next = kind === 'save' ? await api.saveMailSettings({ ...input, enabled, time, zone, to, leads }) : await api.retryMail();
        if (kind === 'save') {
          show(next);
          toast.success('E-Mail-Einstellungen gespeichert');
        } else {
          setState(next);
          if (!next.error) toast.success('Der Mailserver ist wieder erreichbar.');
        }
      }
      onChanged();
    } catch (error) {
      toast.error(errorText(error), { duration: 10000 });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 text-ink sm:px-6">
      <form className="max-w-4xl pt-3" onSubmit={(e) => { e.preventDefault(); void run('save'); }}>
        <Status state={state} busy={busy !== null} onRetry={() => void run('retry')} />

        <div className="border-t border-line">
          <Section title="Erinnerung per E-Mail" text="Geht an ein zentrales Postfach und nennt alle Einträge, die nicht privat sind. Benutzer können sich zusätzlich selbst erinnern lassen, unter Mein Konto.">
            <div className="flex items-center justify-between gap-4">
              <label htmlFor="mail-enabled" className="cursor-pointer font-medium">Erinnerungen verschicken</label>
              <Switch id="mail-enabled" checked={enabled} onCheckedChange={setEnabled} />
            </div>
            <div className="mt-4">
              <label htmlFor="mail-to" className="mb-1 block text-sm text-gray-600">Zieladresse (Pflichtfeld)</label>
              <Input id="mail-to" type="email" autoComplete="off" required placeholder="lizenzen@example.org" value={to} onChange={(e) => setTo(e.target.value)} className="h-10 bg-white" />
            </div>
            <div className="mt-4"><LeadPicker value={leads} saved={state.leads} onChange={setLeads} /></div>
            <div className="mt-4 flex flex-wrap gap-4">
              <div>
                <label htmlFor="mail-time" className="mb-1 block text-sm text-gray-600">Täglich um</label>
                <input id="mail-time" type="time" required value={time} onChange={(e) => setTime(e.target.value)} className={`${FIELD} w-32`} />
              </div>
              {zones.length > 1 && (
                <div>
                  <label htmlFor="mail-zone" className="mb-1 block text-sm text-gray-600">Zeitzone</label>
                  <select id="mail-zone" value={zone} onChange={(e) => setZone(e.target.value)} className={FIELD}>
                    {zones.map((z) => <option key={z} value={z}>{z}</option>)}
                  </select>
                </div>
              )}
            </div>
            <p className="mt-3 text-sm text-gray-600">
              {zones.length === 1 && `Zeitzone ${zone}. `}Ist der Mailserver nicht erreichbar, folgt stündlich ein neuer Versuch, höchstens {state.maxAttempts} Mal.
              Danach erscheint eine Meldung in LiVault.
            </p>
          </Section>

          <Section title="Mailserver" text="Darüber verschickt LiVault die Mails.">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="mail-host" className="mb-1 block text-sm text-gray-600">Server</label>
                <Input id="mail-host" autoComplete="off" required placeholder="mail.example.org" value={config.host} onChange={(e) => set({ host: e.target.value })} className="h-10 bg-white" />
              </div>
              <div>
                <label htmlFor="mail-port" className="mb-1 block text-sm text-gray-600">Port</label>
                <Input id="mail-port" type="number" min={1} max={65535} required value={config.port || ''} onChange={(e) => set({ port: Number(e.target.value) })} className="h-10 bg-white" />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="mail-security" className="mb-1 block text-sm text-gray-600">Verschlüsselung</label>
                <select
                  id="mail-security"
                  value={config.security}
                  onChange={(e) => {
                    const next = SECURITY.find((s) => s.id === e.target.value)!;
                    // A port of one's own stays.
                    set({ security: next.id, ...(SECURITY.some((s) => s.port === config.port) ? { port: next.port } : {}) });
                  }}
                  className={FIELD}
                >
                  {SECURITY.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </select>
                {config.security === 'none' && (
                  <p role="alert" className="mt-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
                    Kennwort und Mails gehen lesbar durch das Netz. Nur für einen Mailserver auf demselben Rechner oder in einem Netz, dem alle vertrauen.
                  </p>
                )}
              </div>
              <div>
                <label htmlFor="mail-username" className="mb-1 block text-sm text-gray-600">Benutzername (leer: ohne Anmeldung)</label>
                <Input id="mail-username" autoComplete="off" value={config.username} onChange={(e) => set({ username: e.target.value })} className="h-10 bg-white" />
              </div>
              <div>
                <label htmlFor="mail-password" className="mb-1 block text-sm text-gray-600">Kennwort{state.passwordSet && ' (gespeichert, leer lassen)'}</label>
                <Input id="mail-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="h-10 bg-white" />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="mail-from" className="mb-1 block text-sm text-gray-600">Absenderadresse</label>
                <Input id="mail-from" type="email" autoComplete="off" required placeholder="livault@example.org" value={config.from} onChange={(e) => set({ from: e.target.value })} className="h-10 bg-white" />
              </div>
            </div>
            {dirty && <p role="status" className="mt-4 text-sm font-medium">Geändert, aber noch nicht gespeichert.</p>}
            <div className="mt-4 flex flex-wrap gap-3">
              <Button type="button" variant="outline" disabled={busy !== null || !to.trim()} onClick={() => void run('test')} className="h-10 border-line-strong">
                {busy === 'test' ? 'Wird verschickt...' : 'Testmail an die Zieladresse'}
              </Button>
              <Button type="submit" disabled={busy !== null || leads.length === 0} className="h-10 bg-brand hover:bg-brand-dark">
                {busy === 'save' ? 'Speichert...' : 'Speichern'}
              </Button>
            </div>
          </Section>
        </div>
      </form>
    </div>
  );
}
