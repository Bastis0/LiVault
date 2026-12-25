import { useCallback, useEffect, useState } from 'react';
import { Laptop, Smartphone } from 'lucide-react';
import { toast } from 'sonner';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { formatServerTime, parseServerTime } from '@/lib/utils';
import type { Device, DevicePolicy } from '@/types';
import { Section } from './Section';

const PLATFORMS: Record<string, string> = { android: 'Android', windows: 'Windows', linux: 'Linux', desktop: 'Desktop' };
const DAY_MS = 24 * 60 * 60 * 1000;

const message = (error: unknown, fallback: string) => (error as { message?: string }).message || fallback;

function stateText(d: Device): string {
  if (d.state === 'done') return `Daten auf dem Gerät gelöscht am ${formatServerTime(d.done_at!)}`;
  if (d.state === 'delivered') return 'Gemeldet, Löschen nicht bestätigt. Die App ist vermutlich älter als 0.5.0.';
  return 'Wartet: Das Gerät hat sich noch nicht gemeldet.';
}

const REASONS: Record<string, string> = {
  device_removed: 'Entfernt',
  user_deleted: 'Benutzer gelöscht',
  device_expired: 'Wegen fehlenden Kontakts entfernt',
};

function DeviceRow({ device, showUser, onRemove }: { device: Device; showUser: boolean; onRemove?: () => void }) {
  const Icon = device.platform === 'android' ? Smartphone : Laptop;
  const facts = [
    PLATFORMS[device.platform ?? ''] ?? 'System unbekannt',
    ...(showUser ? [`Benutzer ${device.username}`] : []),
    ...(device.kind === 'device' ? [`angemeldet am ${parseServerTime(device.created_at).toLocaleDateString('de-DE')}`] : []),
  ];
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <Icon className="h-5 w-5 shrink-0 text-gray-500" aria-hidden="true" />
      <div className="min-w-48 flex-1 [overflow-wrap:anywhere]">
        <p className="font-medium">{device.name}</p>
        <p className="text-sm text-gray-600">{facts.join(' · ')}</p>
        {device.kind === 'device' ? (
          <p className="text-sm text-gray-600">
            Letzter Kontakt: {device.last_seen_at ? formatServerTime(device.last_seen_at) : 'unbekannt'}
          </p>
        ) : (
          <p className="text-sm text-gray-600">
            {REASONS[device.reason ?? ''] ?? 'Entfernt'} am {formatServerTime(device.removed_at!)}. {stateText(device)}
          </p>
        )}
      </div>
      {onRemove && (
        <Button
          variant="outline"
          onClick={onRemove}
          aria-label={`Gerät ${device.name} entfernen`}
          className="h-11 border-red-300 text-red-700 hover:bg-red-50 hover:text-red-700 sm:h-10"
        >
          Entfernen
        </Button>
      )}
    </li>
  );
}

const LIMITS = [
  {
    key: 'offline_wipe_days', max: 365, preset: 14, label: 'Daten auf dem Gerät löschen',
    text: 'Erreicht eine App den Server so lange nicht, löscht sie die Serverdaten auf dem Gerät. Beim nächsten Kontakt lädt sie alles neu. Nicht übertragene Änderungen gehen dabei verloren.',
  },
  {
    key: 'device_expiry_days', max: 3650, preset: 90, label: 'Gerät vom Server entfernen',
    text: 'Meldet sich ein Gerät so lange nicht, wird es entfernt und muss sich neu anmelden.',
  },
] as const;

function PolicySection({ devices, onSaved }: { devices: Device[]; onSaved: () => void }) {
  const [policy, setPolicy] = useState<DevicePolicy | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.getDevicePolicy().then(setPolicy).catch(() => setFailed(true));
  }, []);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!policy) return;
    const limit = policy.device_expiry_days;
    const overdue = limit > 0
      ? devices.filter((d) => d.kind === 'device' && Date.now() - parseServerTime(d.last_seen_at ?? d.created_at).getTime() > limit * DAY_MS)
      : [];
    if (overdue.length > 0 && !confirm(
      `Schon länger als ${limit} Tage ohne Kontakt: ${overdue.map((d) => d.name).join(', ')}. ` +
      'Diese Geräte werden innerhalb einer Stunde entfernt. Trotzdem speichern?'
    )) return;
    setSaving(true);
    try {
      setPolicy(await api.setDevicePolicy(policy));
      toast.success('Fristen gespeichert');
      onSaved();
    } catch (error) {
      toast.error(message(error, 'Speichern fehlgeschlagen'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section title="Geräte ohne Kontakt" text="Schutz für verlorene oder vergessene Geräte. Gilt für alle Benutzer.">
      {failed && <p role="alert" className="text-red-700">Die Fristen konnten nicht geladen werden.</p>}
      {policy && (
        <form onSubmit={save} className="space-y-5">
          {LIMITS.map(({ key, max, preset, label, text }) => (
            <div key={key}>
              <div className="flex items-center justify-between gap-4">
                <label htmlFor={`${key}-on`} className="cursor-pointer font-medium">{label}</label>
                <Switch
                  id={`${key}-on`}
                  checked={policy[key] !== 0}
                  onCheckedChange={(on) => setPolicy({ ...policy, [key]: on ? preset : 0 })}
                />
              </div>
              <p className="mt-1 text-sm text-gray-600">{text}</p>
              {policy[key] !== 0 && (
                <div className="mt-2 flex items-center gap-2">
                  <label htmlFor={key} className="text-sm">Nach</label>
                  <Input
                    id={key}
                    type="number"
                    min={1}
                    max={max}
                    required
                    // NaN is the empty field; 0 would switch the limit off.
                    value={Number.isNaN(policy[key]) ? '' : policy[key]}
                    onChange={(e) => setPolicy({ ...policy, [key]: Number(e.target.value) || NaN })}
                    className="h-10 w-24 bg-white"
                  />
                  <span className="text-sm">Tagen ohne Kontakt</span>
                </div>
              )}
            </div>
          ))}
          <Button type="submit" disabled={saving} className="h-10 bg-brand hover:bg-brand-dark">
            {saving ? 'Speichert...' : 'Fristen speichern'}
          </Button>
        </form>
      )}
    </Section>
  );
}

export function DeviceSettings({ isAdmin }: { isAdmin: boolean }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Device | null>(null);

  const load = useCallback(async () => {
    try {
      setDevices(await api.getDevices());
      setError(null);
    } catch (e) {
      setError(message(e, 'Die Geräte konnten nicht geladen werden.'));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const remove = async (device: Device) => {
    try {
      await api.removeDevice(device.id);
      toast.success(`Gerät „${device.name}“ entfernt`);
    } catch (e) {
      toast.error(message(e, 'Entfernen fehlgeschlagen'));
    }
    await load();
  };

  const active = devices?.filter((d) => d.kind === 'device') ?? [];
  const removed = devices?.filter((d) => d.kind === 'removed') ?? [];
  const showUser = devices?.some((d) => !d.own) ?? false;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 text-ink sm:px-6">
      <div className="max-w-4xl">
        <Section title="Angemeldete Geräte" text="Apps, die sich mit diesem Server synchronisieren.">
          {error && (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-red-700">
              <p>{error}</p>
              <Button variant="outline" onClick={() => void load()} className="h-10 border-line-strong text-ink">Erneut versuchen</Button>
            </div>
          )}
          {!devices && !error && <p role="status" className="text-gray-600">Lädt...</p>}
          {devices && active.length === 0 && (
            <p className="text-gray-600">Noch kein Gerät. Trage in der LiVault-App unter „Einstellungen“ die Adresse dieses Servers ein.</p>
          )}
          <ul className="-my-3 divide-y divide-line">
            {active.map((d) => <DeviceRow key={d.id} device={d} showUser={showUser} onRemove={() => setRemoving(d)} />)}
          </ul>
        </Section>

        {removed.length > 0 && (
          <Section title="Entfernte Geräte" text="Zeigt, ob die Daten auf dem Gerät schon gelöscht sind. Bestätigte Einträge verschwinden nach 90 Tagen.">
            <ul className="-my-3 divide-y divide-line">
              {removed.map((d) => <DeviceRow key={d.id} device={d} showUser={showUser} />)}
            </ul>
          </Section>
        )}

        {isAdmin && devices && <PolicySection devices={devices} onSaved={() => void load()} />}
      </div>

      <AlertDialog open={removing !== null} onOpenChange={(open) => { if (!open) setRemoving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>„{removing?.name}“ entfernen?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-ink">
                <p>
                  Das Gerät hat sofort keinen Zugriff mehr. Beim nächsten Kontakt mit dem Server löscht die App alle
                  Serverdaten, auch noch nicht übertragene Änderungen.
                </p>
                <p>
                  Solange das Gerät den Server nicht erreicht, bleiben die Daten darauf. Bei Verlust oder Diebstahl zusätzlich
                  das Passwort des Benutzers ändern.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-11 sm:h-10">Abbrechen</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => { if (removing) void remove(removing); }}
              className="h-11 bg-red-700 text-white hover:bg-red-800 sm:h-10"
            >
              Gerät entfernen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
