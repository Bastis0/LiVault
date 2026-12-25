import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { User } from '@/types';
import type { Design } from '@/shared/design';
import { DesignPicker } from '@/shared/DesignPicker';
import { ReminderSection } from './ReminderSection';
import { Section } from './Section';

interface AccountSettingsProps {
  currentUser: User | null;
  onProfileUpdated: () => void;
  design: Design;
  onDesignChange: (design: Design) => void;
}

export function AccountSettings({ currentUser, onProfileUpdated, design, onDesignChange }: AccountSettingsProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isSavingPassword, setIsSavingPassword] = useState(false);
  const [copyEnabled, setCopyEnabled] = useState(true);
  const [isSavingSettings, setIsSavingSettings] = useState(false);

  const [twoFAEnabled, setTwoFAEnabled] = useState(false);
  const [twoFASecret, setTwoFASecret] = useState('');
  const [twoFAQr, setTwoFAQr] = useState('');
  const [twoFAToken, setTwoFAToken] = useState('');
  const [isSettingUp2FA, setIsSettingUp2FA] = useState(false);
  const [isVerifying2FA, setIsVerifying2FA] = useState(false);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [isGeneratingCodes, setIsGeneratingCodes] = useState(false);

  useEffect(() => {
    setTwoFAEnabled((currentUser?.two_fa_enabled ?? 0) === 1);
    setCopyEnabled((currentUser?.copy_enabled ?? 1) === 1);
  }, [currentUser]);

  const handleChangePassword = async () => {
    if (!currentPassword || !newPassword) {
      toast.error('Bitte alle Passwortfelder ausfüllen');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('Passwörter stimmen nicht überein');
      return;
    }

    try {
      setIsSavingPassword(true);
      await api.changePassword(currentPassword, newPassword);
      toast.success('Passwort geändert');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Passwortänderung fehlgeschlagen');
    } finally {
      setIsSavingPassword(false);
    }
  };

  const handleSaveSettings = async () => {
    try {
      setIsSavingSettings(true);
      await api.updateUserSettings(undefined, copyEnabled);
      if (typeof window !== 'undefined') {
        localStorage.setItem('preview_width', '50');
      }
      toast.success('Einstellungen gespeichert');
      onProfileUpdated();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Einstellungen speichern fehlgeschlagen');
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleSetup2FA = async () => {
    try {
      setIsSettingUp2FA(true);
      const res = await api.setupUser2FA();
      setTwoFASecret(res.secret);
      setTwoFAQr(res.qrCode);
      setTwoFAToken('');
    } catch (error) {
      toast.error((error as { message?: string }).message || '2FA-Setup fehlgeschlagen');
    } finally {
      setIsSettingUp2FA(false);
    }
  };

  const handleVerify2FA = async () => {
    if (!twoFASecret || !twoFAToken) {
      toast.error('Token fehlt');
      return;
    }
    try {
      setIsVerifying2FA(true);
      await api.verifyUser2FA(twoFAToken, twoFASecret);
      toast.success('2FA aktiviert');
      setTwoFAEnabled(true);
      setTwoFASecret('');
      setTwoFAQr('');
      setTwoFAToken('');
      onProfileUpdated();
    } catch (error) {
      toast.error((error as { message?: string }).message || '2FA Verifizierung fehlgeschlagen');
    } finally {
      setIsVerifying2FA(false);
    }
  };

  const handleDisable2FA = async () => {
    try {
      await api.disableUser2FA();
      toast.success('2FA deaktiviert');
      setTwoFAEnabled(false);
      setBackupCodes([]);
      onProfileUpdated();
    } catch (error) {
      toast.error((error as { message?: string }).message || '2FA Deaktivierung fehlgeschlagen');
    }
  };

  const handleGenerateCodes = async () => {
    try {
      setIsGeneratingCodes(true);
      const res = await api.generateUserBackupCodes();
      setBackupCodes(res.codes || []);
      toast.success('Backup-Codes erzeugt');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Backup-Codes fehlgeschlagen');
    } finally {
      setIsGeneratingCodes(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 text-ink sm:px-6">
      <div className="max-w-4xl">
        <div className="pb-5 pt-1">
          <p className="font-medium">{currentUser?.full_name || currentUser?.username}</p>
          <p className="break-all text-sm text-gray-600">
            Benutzername {currentUser?.username}{currentUser?.email && `, ${currentUser.email}`}
          </p>
        </div>

        <div className="border-t border-line">
          <Section title="Design" text="Gilt für dieses Konto in der Web-App.">
            <DesignPicker value={design} onChange={onDesignChange} />
          </Section>

          <ReminderSection />

          <Section title="Passwort">
            <div className="max-w-md space-y-4">
              <div className="space-y-2">
                <Label htmlFor="currentPassword">Aktuelles Passwort</Label>
                <Input
                  id="currentPassword"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="newPassword">Neues Passwort</Label>
                <Input
                  id="newPassword"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="confirmPassword">Neues Passwort bestätigen</Label>
                <Input
                  id="confirmPassword"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
              <Button
                onClick={handleChangePassword}
                disabled={isSavingPassword}
                className="bg-brand hover:bg-brand-dark"
              >
                {isSavingPassword ? 'Speichern...' : 'Passwort ändern'}
              </Button>
            </div>
          </Section>

          <Section
            title="Zwei-Faktor-Anmeldung"
            text={twoFAEnabled ? 'Aktiv: Bei der Anmeldung wird zusätzlich ein Code abgefragt.' : 'Nicht aktiv.'}
          >
            {!twoFAEnabled ? (
              <>
                {!twoFAQr ? (
                  <Button
                    onClick={handleSetup2FA}
                    disabled={isSettingUp2FA}
                    className="bg-brand hover:bg-brand-dark"
                  >
                    {isSettingUp2FA ? 'Setup...' : '2FA einrichten'}
                  </Button>
                ) : (
                  <div className="space-y-4">
                    <div className="flex items-center gap-4">
                      <img src={twoFAQr} alt="2FA QR" className="h-28 w-28 border rounded" />
                      <div className="text-sm text-gray-600">
                        <p>Scanne den QR‑Code mit einer Authenticator‑App.</p>
                        <p className="mt-2 font-mono text-xs break-all">Secret: {twoFASecret}</p>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="twoFAToken">Bestätigungscode</Label>
                      <Input
                        id="twoFAToken"
                        value={twoFAToken}
                        onChange={(e) => setTwoFAToken(e.target.value)}
                        placeholder="123456"
                      />
                    </div>
                    <Button
                      onClick={handleVerify2FA}
                      disabled={isVerifying2FA}
                      className="bg-brand hover:bg-brand-dark"
                    >
                      {isVerifying2FA ? 'Verifizieren...' : '2FA aktivieren'}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <div className="space-y-4">
                <Button
                  variant="outline"
                  onClick={handleGenerateCodes}
                  disabled={isGeneratingCodes}
                  className="border-line-strong hover:bg-shell-hover"
                >
                  {isGeneratingCodes ? 'Erzeuge...' : 'Backup-Codes erzeugen'}
                </Button>
                {backupCodes.length > 0 && (
                  <div className="rounded-lg border border-line p-3 bg-shell-surface">
                    <p className="text-sm text-gray-600 mb-2">
                      Diese Codes werden nur einmal angezeigt. Bitte sicher speichern.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {backupCodes.map((c) => (
                        <code key={c} className="bg-white border border-line-strong px-2 py-1 rounded text-xs font-mono">
                          {c}
                        </code>
                      ))}
                    </div>
                  </div>
                )}
                <Button variant="outline" onClick={handleDisable2FA} className="text-red-600 border-red-200 hover:bg-red-50">
                  2FA deaktivieren
                </Button>
              </div>
            )}
          </Section>

          <Section title="Ansicht und Kopieren">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <p className="font-medium">Kopieren erlauben</p>
                  <p className="text-sm text-gray-500">Erlaubt das Kopieren von Lizenzdaten</p>
                </div>
                <Switch checked={copyEnabled} onCheckedChange={setCopyEnabled} />
              </div>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={handleSaveSettings}
                  disabled={isSavingSettings}
                  className="border-line-strong hover:bg-shell-hover"
                >
                  {isSavingSettings ? 'Speichern...' : 'Einstellungen speichern'}
                </Button>
                <Button
                  variant="outline"
                  onClick={async () => {
                    try {
                      await api.updateUserSettings(50);
                      if (typeof window !== 'undefined') {
                        localStorage.setItem('preview_width', '50');
                      }
                      toast.success('Vorschau-Breite zurückgesetzt');
                      onProfileUpdated();
                    } catch (error) {
                      toast.error((error as { message?: string }).message || 'Zurücksetzen fehlgeschlagen');
                    }
                  }}
                  className="border-line-strong hover:bg-shell-hover"
                >
                  Breite zurücksetzen
                </Button>
              </div>
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}
