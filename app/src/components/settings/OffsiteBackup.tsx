import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { ApiError, api, type OffsiteInput, type OffsiteState, type OffsiteTargetId } from '@/lib/api';
import { NO_PASSPHRASE, passphraseProblem } from '@/lib/passphrase';
import { PassphraseFields } from './PassphraseFields';
import { Section } from './Section';

const FIELDS: Record<OffsiteTargetId, { key: string; label: string; placeholder: string; wide?: boolean }[]> = {
  smb: [
    { key: 'server', label: 'Server', placeholder: 'nas oder 192.168.1.10' },
    { key: 'share', label: 'Freigabe', placeholder: 'backup' },
    { key: 'folder', label: 'Ordner (muss vorhanden sein)', placeholder: 'livault' },
    { key: 'username', label: 'Benutzername', placeholder: '' },
  ],
  webdav: [
    { key: 'url', label: 'Adresse des Ordners (muss vorhanden sein)', placeholder: 'https://nas:5006/backup/livault', wide: true },
    { key: 'username', label: 'Benutzername', placeholder: '' },
  ],
};

const errorText = (error: unknown) => (error as { message?: string }).message || 'Unbekannter Fehler';
const formatTime = (iso: string) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });

function Passphrase({ isSet, onSaved }: { isSet: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [entry, setEntry] = useState(NO_PASSPHRASE);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const problem = passphraseProblem(entry);
    if (problem) return toast.error(problem);
    setSaving(true);
    try {
      await api.setOffsitePassphrase(entry.first);
      toast.success('Passphrase gespeichert');
      setEntry(NO_PASSPHRASE);
      setEditing(false);
      onSaved();
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setSaving(false);
    }
  };

  if (isSet && !editing) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p><span className="font-medium">Passphrase ist festgelegt.</span> <span className="text-gray-600">Sie wird nicht mehr angezeigt.</span></p>
        <Button variant="outline" onClick={() => setEditing(true)} className="h-10 border-line-strong">Ändern</Button>
      </div>
    );
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <PassphraseFields id="offsite-passphrase" value={entry} onChange={setEntry} />
      <p className="mt-3 text-sm text-gray-600">
        Bewahren Sie die Passphrase in Ihrem Passwortmanager auf. Ohne sie lassen sich die Kopien nicht einspielen.
        {isSet && ' Vorhandene Kopien behalten die bisherige Passphrase.'}
      </p>
      <div className="mt-4 flex gap-3">
        {isSet && <Button type="button" variant="outline" onClick={() => setEditing(false)} className="h-10 border-line-strong">Abbrechen</Button>}
        <Button type="submit" disabled={saving} className="h-10 bg-brand hover:bg-brand-dark">{saving ? 'Speichert...' : 'Passphrase speichern'}</Button>
      </div>
    </form>
  );
}

function Target({ id, title, state, usable, onSaved, onDirtyChange }: {
  id: OffsiteTargetId;
  title: string;
  state: OffsiteState;
  usable: boolean;
  onSaved: () => void;
  /** Copies use the stored values, so the page has to know about pending edits. */
  onDirtyChange: (id: OffsiteTargetId, dirty: boolean) => void;
}) {
  const saved = state[id];
  const [enabled, setEnabled] = useState(saved.enabled);
  const [config, setConfig] = useState<Record<string, string>>(saved.config ?? {});
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  // Reported by the test, sent back once the administrator confirms it.
  const [certificate, setCertificate] = useState<string | null>(null);

  const stored = saved.config as Record<string, string> | null;
  const dirty = enabled !== saved.enabled || password !== '' ||
    FIELDS[id].some(({ key }) => (config[key] ?? '') !== (stored?.[key] ?? ''));
  useEffect(() => { onDirtyChange(id, dirty); }, [id, dirty, onDirtyChange]);

  const run = async (kind: 'test' | 'save', fingerprint?: string) => {
    const input: OffsiteInput = { enabled, config, password: password || undefined, fingerprint };
    setBusy(kind);
    try {
      if (kind === 'test') {
        await api.testOffsiteTarget(id, input);
        toast.success(`Verbindung klappt: Datei geschrieben, gelesen und gelöscht.${dirty && !fingerprint ? ' Die Angaben sind noch nicht gespeichert.' : ''}`);
        if (fingerprint) {
          await api.saveOffsiteTarget(id, input);
          toast.success(`${title} gespeichert`);
          setPassword('');
          onSaved();
        }
      } else {
        await api.saveOffsiteTarget(id, input);
        toast.success(`${title} gespeichert`);
        setPassword('');
        onSaved();
      }
      setCertificate(null);
    } catch (error) {
      const unknown = error instanceof ApiError ? error.fingerprint : undefined;
      if (unknown) setCertificate(unknown);
      else toast.error(errorText(error), { duration: 10000 });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="border-t border-line pt-5">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor={`offsite-${id}`} className="cursor-pointer">
          <span className="block font-semibold">{title}</span>
          <span className="block text-sm text-gray-600">
            {!usable ? 'Auf dem Server fehlt das Programm smbclient.'
              : saved.copiedAt ? `Letzte Kopie: ${formatTime(saved.copiedAt)}`
              : saved.enabled ? 'Noch keine Kopie' : 'Ausgeschaltet'}
          </span>
        </label>
        <Switch id={`offsite-${id}`} checked={enabled} disabled={!usable && !enabled} onCheckedChange={setEnabled} />
      </div>
      {saved.enabled && saved.error && (
        <p role="alert" className="mt-3 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
          {saved.error}{saved.errorAt && ` Letzter Versuch: ${formatTime(saved.errorAt)}.`} Der Server versucht es stündlich erneut.
        </p>
      )}
      {(enabled || saved.config) && (
        <form className="mt-4" onSubmit={(e) => { e.preventDefault(); void run('save'); }}>
          <div className="grid gap-4 sm:grid-cols-2">
            {FIELDS[id].map(({ key, label, placeholder, wide }) => (
              <div key={key} className={wide ? 'sm:col-span-2' : undefined}>
                <label htmlFor={`offsite-${id}-${key}`} className="mb-1 block text-sm text-gray-600">{label}</label>
                <Input
                  id={`offsite-${id}-${key}`}
                  autoComplete="off"
                  placeholder={placeholder}
                  value={config[key] ?? ''}
                  onChange={(e) => { setConfig((c) => ({ ...c, [key]: e.target.value })); setCertificate(null); }}
                  className="h-10 bg-white"
                />
              </div>
            ))}
            <div>
              <label htmlFor={`offsite-${id}-password`} className="mb-1 block text-sm text-gray-600">
                Kennwort{saved.passwordSet && ' (gespeichert, leer lassen)'}
              </label>
              <Input
                id={`offsite-${id}-password`}
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-10 bg-white"
              />
            </div>
          </div>
          {certificate && (
            <div role="alert" className="mt-4 rounded-md border border-line-strong bg-shell-surface px-4 py-3 text-sm">
              <p className="font-semibold">Das Zertifikat des NAS ist nicht öffentlich bestätigt.</p>
              <p className="mt-1">Vergleichen Sie den SHA-256-Fingerabdruck mit dem Ihres NAS. Bisher wurden keine Zugangsdaten gesendet.</p>
              <p className="mt-2 break-all font-mono text-xs">{certificate}</p>
              <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void run('test', certificate)} className="mt-3 h-10 border-line-strong">
                Zertifikat vertrauen und speichern
              </Button>
            </div>
          )}
          {dirty && <p role="status" className="mt-4 text-sm font-medium">Geändert, aber noch nicht gespeichert.</p>}
          <div className="mt-4 flex flex-wrap gap-3">
            <Button type="button" variant="outline" disabled={busy !== null || !usable} onClick={() => void run('test')} className="h-10 border-line-strong">
              {busy === 'test' ? 'Wird getestet...' : 'Verbindung testen'}
            </Button>
            <Button type="submit" disabled={busy !== null} className="h-10 bg-brand hover:bg-brand-dark">
              {busy === 'save' ? 'Speichert...' : 'Speichern'}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Encrypted copies of the auto-backups on a NAS. refreshKey: reload after a new backup. */
export function OffsiteBackup({ refreshKey, autoBackupOff }: { refreshKey: number; autoBackupOff: boolean }) {
  const [state, setState] = useState<OffsiteState | null>(null);
  const [dirty, setDirty] = useState({ smb: false, webdav: false });
  // Counted up after saving, so that form starts over with the stored values.
  const [saves, setSaves] = useState({ smb: 0, webdav: 0 });
  const handleDirty = useCallback((id: OffsiteTargetId, value: boolean) => setDirty((d) => ({ ...d, [id]: value })), []);
  const pending = dirty.smb || dirty.webdav;

  const load = useCallback(async () => {
    try {
      setState(await api.getOffsiteState());
    } catch (error) {
      toast.error(errorText(error));
    }
  }, []);

  useEffect(() => { void load(); }, [load, refreshKey]);

  // Follow a running copy until it is finished.
  const running = state?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [running, load]);

  const handleSaved = async (id: OffsiteTargetId) => {
    await load();
    setSaves((n) => ({ ...n, [id]: n[id] + 1 }));
  };

  const copyNow = async () => {
    try {
      await api.runOffsiteCopy();
      await load();
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  return (
    <Section
      title="Kopie auf dem NAS"
      text="Jedes automatische Backup wird verschlüsselt auf das NAS übertragen und dort geprüft. Es gilt dieselbe Aufbewahrung."
    >
      {!state ? <p className="text-gray-600">Lädt...</p> : (
        <div className="space-y-5">
          {!state.smb.enabled && !state.webdav.enabled && (
            <p className="rounded-md bg-shell-surface px-4 py-3 text-sm">
              Die Backups auf dem Server kann nur dieser Server lesen. Fällt er aus, helfen nur eine Kopie auf dem NAS
              oder ein heruntergeladenes Backup, beide mit Passphrase.
            </p>
          )}
          <Passphrase isSet={state.passphraseSet} onSaved={load} />
          {state.passphraseSet && (
            <>
              <Target key={`smb-${saves.smb}`} id="smb" title="Windows-Freigabe (SMB)" state={state} usable={state.smbAvailable} onSaved={() => void handleSaved('smb')} onDirtyChange={handleDirty} />
              <Target key={`webdav-${saves.webdav}`} id="webdav" title="WebDAV" state={state} usable onSaved={() => void handleSaved('webdav')} onDirtyChange={handleDirty} />
              {(state.smb.enabled || state.webdav.enabled) && (
                <div className="border-t border-line pt-5">
                  {autoBackupOff && (
                    <p className="mb-4 rounded-md bg-shell-surface px-4 py-3 text-sm">
                      Das automatische Backup ist ausgeschaltet. Neue Kopien entstehen nur, wenn Sie oben „Jetzt sichern“ wählen.
                    </p>
                  )}
                  <Button variant="outline" disabled={running || pending} onClick={copyNow} className="h-10 border-line-strong">
                    {running ? 'Wird übertragen...' : 'Neuestes Backup jetzt kopieren'}
                  </Button>
                  {pending && <p className="mt-2 text-sm text-gray-600">Zuerst die geänderten Angaben oben speichern.</p>}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Section>
  );
}
