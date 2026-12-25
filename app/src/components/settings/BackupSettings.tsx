import { useState, useRef, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { NO_PASSPHRASE, passphraseProblem } from '@/lib/passphrase';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Download } from 'lucide-react';
import { OffsiteBackup } from './OffsiteBackup';
import { PassphraseFields } from './PassphraseFields';
import { Section } from './Section';

const RETENTION_FIELDS = [
  { key: 'keepDays', label: 'Tage', min: 0 },
  { key: 'keepWeeks', label: 'Wochen', min: 0 },
  { key: 'keepMonths', label: 'Monate', min: 0 },
  { key: 'keep', label: 'Neueste (Anzahl)', min: 1 }
] as const;

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

const FIELD =
  'h-10 rounded-md border border-line-strong bg-white px-3 text-ink focus-visible:border-brand focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand disabled:opacity-50';

/** The schedule in words, so nobody has to work it out from the fields. */
function describeSchedule(s: { unit: string; value: number; time: string; weekday: number }): string {
  if (s.unit === 'hours') return s.value === 1 ? 'Jede Stunde' : `Alle ${s.value} Stunden`;
  if (s.unit === 'weekly') {
    const day = WEEKDAYS[s.weekday] ?? WEEKDAYS[0];
    return `${s.value === 1 ? `Jeden ${day}` : `Alle ${s.value} Wochen am ${day}`} um ${s.time} Uhr`;
  }
  return `${s.value === 1 ? 'Täglich' : `Alle ${s.value} Tage`} um ${s.time} Uhr`;
}

const warnMissing = (missing: number) => {
  if (missing > 0) toast.warning(`${missing} Anhang-Datei(en) fehlen auf dem Server und sind nicht in der Sicherung.`, { duration: 15000 });
};

export function BackupSettings({ onRestored }: { onRestored: () => void }) {
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [newPassphrase, setNewPassphrase] = useState(NO_PASSPHRASE);
  const [isRestoring, setIsRestoring] = useState(false);
  const [autoSettings, setAutoSettings] = useState<{
    enabled: boolean;
    unit: 'hours' | 'days' | 'weekly';
    value: number;
    time: string;
    weekday: number;
    keep: number;
    keepDays: number;
    keepWeeks: number;
    keepMonths: number;
    directory: string;
    databaseEncrypted: boolean;
    encryptionError: string | null;
    plainAttachments: number;
  } | null>(null);
  // As stored on the server, unlike the switch above the fields.
  const [autoEnabled, setAutoEnabled] = useState<boolean | null>(null);
  const [isSavingAuto, setIsSavingAuto] = useState(false);
  const [isRunningAuto, setIsRunningAuto] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // An encrypted file waits here until its passphrase was entered.
  const [encryptedFile, setEncryptedFile] = useState<File | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [offsiteKey, setOffsiteKey] = useState(0);

  useEffect(() => {
    const load = async () => {
      try {
        const data = await api.getAutoBackupSettings();
        setAutoSettings(data);
        setAutoEnabled(data.enabled);
      } catch {
        // ignore load errors
      }
    };
    load();
  }, []);

  const handleBackup = async () => {
    const problem = passphraseProblem(newPassphrase);
    if (problem) return toast.error(problem);
    setIsBackingUp(true);
    try {
      const { blob, missing } = await api.backupDatabase(newPassphrase.first);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `livault-backup-${new Date().toISOString().split('T')[0]}.lvbackup`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      setNewPassphrase(NO_PASSPHRASE);
      toast.success('Backup mit Anhängen erstellt');
      warnMissing(missing);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Backup fehlgeschlagen');
    } finally {
      setIsBackingUp(false);
    }
  };

  const handleRestoreClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Choosing the same file again must fire the event again.
    e.target.value = '';
    if (!file) return;
    if (file.name.endsWith('.lvbackup')) {
      setRestorePassphrase('');
      setEncryptedFile(file);
      return;
    }
    await restore(file);
  };

  const restore = async (file: File, passphrase?: string) => {
    if (!confirm(
      'WARNUNG: Das Wiederherstellen eines Backups ersetzt alle aktuellen Daten und Anhänge. ' +
      'Der jetzige Stand wird vorher auf dem Server gesichert. ' +
      'Möchten Sie wirklich fortfahren?'
    )) return;

    setIsRestoring(true);
    try {
      const result = await api.restoreDatabase(file, passphrase);
      if (result.includesAttachments) {
        toast.success(`Wiederhergestellt, einschließlich ${result.attachments} Anhang-Datei(en).`);
      } else {
        toast.warning('Datenbank wiederhergestellt. Diese ältere Sicherung enthält keine Anhänge, die Dateien auf dem Server blieben unverändert.', { duration: 15000 });
      }
      setEncryptedFile(null);
      setRestorePassphrase('');
      onRestored();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Wiederherstellung fehlgeschlagen');
    } finally {
      setIsRestoring(false);
    }
  };

  const handleSaveAuto = async () => {
    if (!autoSettings) return;
    setIsSavingAuto(true);
    try {
      await api.updateAutoBackupSettings({
        enabled: autoSettings.enabled,
        unit: autoSettings.unit,
        value: autoSettings.value,
        time: autoSettings.time,
        weekday: autoSettings.weekday,
        keep: autoSettings.keep,
        keepDays: autoSettings.keepDays,
        keepWeeks: autoSettings.keepWeeks,
        keepMonths: autoSettings.keepMonths
      });
      setAutoEnabled(autoSettings.enabled);
      toast.success('Automatisches Backup gespeichert');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Speichern fehlgeschlagen');
    } finally {
      setIsSavingAuto(false);
    }
  };

  const handleRunAuto = async () => {
    setIsRunningAuto(true);
    try {
      const { attachments, missing } = await api.runAutoBackupNow();
      toast.success(`Backup erstellt, einschließlich ${attachments} Anhang-Datei(en)`);
      warnMissing(missing);
      setOffsiteKey(k => k + 1);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Backup fehlgeschlagen');
    } finally {
      setIsRunningAuto(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 text-ink sm:px-6">
      <div className="max-w-4xl">
          {isRestoring && (
            <p role="status" className="mt-6 rounded-md bg-brand-soft px-4 py-3 font-medium text-brand-dark">
              Wiederherstellung läuft. Bitte Fenster geöffnet lassen.
            </p>
          )}

          {autoSettings && !autoSettings.databaseEncrypted && (
            <div role="alert" className="my-6 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
              <p className="font-semibold">Die Datenbank ist nicht verschlüsselt.</p>
              <p className="mt-1">
                Die Umstellung ist beim Start fehlgeschlagen, LiVault arbeitet mit der bisherigen Datei weiter und versucht
                es beim nächsten Start erneut. Auch die Backups auf dem Server sind bis dahin lesbar.
              </p>
              {autoSettings.encryptionError && <p className="mt-1 break-words">Grund: {autoSettings.encryptionError}</p>}
            </div>
          )}

          {autoSettings && autoSettings.databaseEncrypted && autoSettings.plainAttachments > 0 && (
            <div role="alert" className="my-6 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
              <p className="font-semibold">
                {autoSettings.plainAttachments === 1
                  ? 'Ein Anhang ist nicht verschlüsselt.'
                  : `${autoSettings.plainAttachments} Anhänge sind nicht verschlüsselt.`}
              </p>
              <p className="mt-1">
                Sie funktionieren weiter. LiVault versucht es beim nächsten Start des Dienstes erneut, der Grund steht im
                Protokoll des Dienstes.
              </p>
            </div>
          )}

          <Section title="Backup herunterladen" text="Datenbank und alle Anhänge in einer verschlüsselten Datei. Sie lässt sich mit der Passphrase auf jedem LiVault-Server ab Version 1.9.0 einspielen.">
            <form onSubmit={(e) => { e.preventDefault(); void handleBackup(); }}>
              <PassphraseFields id="backup-passphrase" value={newPassphrase} onChange={setNewPassphrase} />
              <p className="mt-3 text-sm text-gray-600">
                Bewahren Sie die Passphrase in Ihrem Passwortmanager auf. Ohne sie ist die Datei wertlos.
              </p>
              <Button type="submit" disabled={isBackingUp} className="mt-4 h-11 bg-brand px-5 font-semibold hover:bg-brand-dark">
                <Download className="h-4 w-4" />
                {isBackingUp ? 'Wird erstellt...' : 'Backup herunterladen'}
              </Button>
            </form>
          </Section>

          <Section
            title="Automatisches Backup"
            text={<>Der Server legt die Dateien hier ab: <span className="break-all font-medium text-ink">{autoSettings?.directory || '...'}</span></>}
          >
            <div className="flex items-center justify-between gap-4 rounded-md bg-shell-surface px-4 py-3">
              <label htmlFor="backup-enabled" className="cursor-pointer">
                <span className="block font-semibold">
                  {!autoSettings ? 'Lädt...' : autoSettings.enabled ? describeSchedule(autoSettings) : 'Ausgeschaltet'}
                </span>
                <span className="block text-sm text-gray-600">
                  {autoSettings?.enabled ? 'Uhrzeit nach der Uhr des Servers' : 'Es werden keine Backups von selbst erstellt'}
                </span>
              </label>
              <Switch
                id="backup-enabled"
                aria-label="Automatisches Backup"
                checked={autoSettings?.enabled || false}
                disabled={!autoSettings}
                onCheckedChange={(enabled) => setAutoSettings(prev => prev ? { ...prev, enabled } : prev)}
              />
            </div>

            <div className="mt-5 flex flex-wrap gap-4">
              <div>
                <label htmlFor="backup-value" className="mb-1 block text-sm text-gray-600">Alle</label>
                <div className="flex gap-2">
                  <input
                    id="backup-value"
                    type="number"
                    min={1}
                    value={autoSettings?.value ?? 1}
                    onChange={(e) => setAutoSettings(prev => prev ? { ...prev, value: Math.max(1, Number(e.target.value || 1)) } : prev)}
                    className={`${FIELD} w-20`}
                  />
                  <select
                    aria-label="Einheit"
                    value={autoSettings?.unit || 'days'}
                    onChange={(e) => setAutoSettings(prev => prev ? { ...prev, unit: e.target.value as 'hours' | 'days' | 'weekly' } : prev)}
                    className={FIELD}
                  >
                    <option value="hours">Stunden</option>
                    <option value="days">Tage</option>
                    <option value="weekly">Wochen</option>
                  </select>
                </div>
              </div>
              {autoSettings?.unit === 'weekly' && (
                <div>
                  <label htmlFor="backup-weekday" className="mb-1 block text-sm text-gray-600">Wochentag</label>
                  <select
                    id="backup-weekday"
                    value={autoSettings.weekday}
                    onChange={(e) => setAutoSettings(prev => prev ? { ...prev, weekday: Number(e.target.value) } : prev)}
                    className={FIELD}
                  >
                    {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
                  </select>
                </div>
              )}
              {/* The server ignores the time of day for an hourly schedule. */}
              {autoSettings?.unit !== 'hours' && (
                <div>
                  <label htmlFor="backup-time" className="mb-1 block text-sm text-gray-600">Uhrzeit</label>
                  <input
                    id="backup-time"
                    type="time"
                    value={autoSettings?.time || '02:00'}
                    onChange={(e) => setAutoSettings(prev => prev ? { ...prev, time: e.target.value } : prev)}
                    className={FIELD}
                  />
                </div>
              )}
            </div>

            <fieldset className="mt-6">
              <legend className="font-medium">Aufbewahrung</legend>
              <div className="mt-2 grid grid-cols-2 gap-4 sm:grid-cols-4">
                {RETENTION_FIELDS.map(({ key, label, min }) => (
                  <div key={key}>
                    <label htmlFor={`backup-${key}`} className="mb-1 block text-sm text-gray-600">{label}</label>
                    <input
                      id={`backup-${key}`}
                      type="number"
                      min={min}
                      max={999}
                      value={autoSettings?.[key] ?? min}
                      onChange={(e) => setAutoSettings(prev => prev ? { ...prev, [key]: Math.max(min, Number(e.target.value || min)) } : prev)}
                      className={`${FIELD} w-full`}
                    />
                  </div>
                ))}
              </div>
              <p className="mt-2 text-sm text-gray-600">
                Behalten wird je Tag, Woche und Monat das neueste Backup, dazu die neuesten unabhängig vom Alter. Alles
                andere löscht der Server nach dem nächsten Backup. 0 schaltet Tage, Wochen oder Monate ab.
              </p>
            </fieldset>

            <div className="mt-6 flex flex-wrap gap-3">
              <Button onClick={handleSaveAuto} disabled={isSavingAuto || !autoSettings} className="h-10 bg-brand hover:bg-brand-dark">
                {isSavingAuto ? 'Speichert...' : 'Einstellungen speichern'}
              </Button>
              <Button variant="outline" onClick={handleRunAuto} disabled={isRunningAuto} className="h-10 border-line-strong">
                {isRunningAuto ? 'Erstellt...' : 'Jetzt sichern'}
              </Button>
            </div>
          </Section>

          <OffsiteBackup refreshKey={offsiteKey} autoBackupOff={autoEnabled === false} />

          <Section title="Wiederherstellen" text="Ersetzt alle aktuellen Daten und Anhänge. Der jetzige Stand wird vorher auf dem Server gesichert.">
            <input
              ref={fileInputRef}
              type="file"
              accept=".db,.sqlite,.sqlite3,.lvbackup"
              onChange={handleFileSelect}
              className="hidden"
            />
            <Button
              variant="outline"
              onClick={handleRestoreClick}
              disabled={isRestoring}
              className="h-10 border-red-300 text-red-700 hover:bg-red-50 hover:text-red-700"
            >
              {isRestoring ? 'Wird wiederhergestellt...' : 'Backup-Datei auswählen'}
            </Button>
            {encryptedFile && (
              <form
                className="mt-4 rounded-md bg-shell-surface px-4 py-4"
                onSubmit={(e) => { e.preventDefault(); void restore(encryptedFile, restorePassphrase); }}
              >
                <label htmlFor="restore-passphrase" className="mb-1 block text-sm">
                  Passphrase für <span className="break-all font-medium">{encryptedFile.name}</span>
                </label>
                <div className="flex flex-wrap gap-3">
                  <Input
                    id="restore-passphrase"
                    type="password"
                    autoComplete="off"
                    autoFocus
                    value={restorePassphrase}
                    onChange={(e) => setRestorePassphrase(e.target.value)}
                    className="h-10 min-w-52 flex-1 bg-white"
                  />
                  <Button type="button" variant="outline" onClick={() => setEncryptedFile(null)} className="h-10 border-line-strong">Abbrechen</Button>
                  <Button type="submit" disabled={isRestoring || !restorePassphrase} className="h-10 bg-brand hover:bg-brand-dark">Wiederherstellen</Button>
                </div>
              </form>
            )}
            <p className="mt-3 text-sm text-gray-600">
              Kopien vom NAS und heruntergeladene Backups (.lvbackup) brauchen die Passphrase. Automatische Backups (.db)
              lassen sich nur auf dem Server einspielen, der sie erstellt hat. Ältere, unverschlüsselte Backups bleiben
              verwendbar, vor 1.3.9 allerdings ohne Anhänge.
            </p>
          </Section>
      </div>
    </div>
  );
}
