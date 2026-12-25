// Address and login of a NAS target, used for setting up copies and for restoring.
import type { TargetKind } from '../../lib/offsite';
import { Field } from '../Field';
import { SECONDARY } from './styles';

export const TARGET_FIELDS: Record<TargetKind, { key: string; label: string; placeholder: string }[]> = {
  smb: [
    { key: 'server', label: 'Server', placeholder: 'nas oder 192.168.1.10' },
    { key: 'share', label: 'Freigabe', placeholder: 'backup' },
    { key: 'folder', label: 'Ordner (muss vorhanden sein)', placeholder: 'livault' },
    { key: 'username', label: 'Benutzername', placeholder: '' },
  ],
  webdav: [
    { key: 'url', label: 'Adresse des Ordners (muss vorhanden sein)', placeholder: 'https://nas:5006/backup/livault' },
    { key: 'username', label: 'Benutzername', placeholder: '' },
  ],
};

export function TargetFields({ idPrefix, kind, config, password, passwordSet, onConfig, onPassword }: {
  idPrefix: string;
  kind: TargetKind;
  config: Record<string, string>;
  password: string;
  passwordSet: boolean;
  onConfig: (config: Record<string, string>) => void;
  onPassword: (password: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {TARGET_FIELDS[kind].map(({ key, label, placeholder }) => (
        <Field
          key={key}
          id={`${idPrefix}-${key}`}
          label={label}
          placeholder={placeholder}
          inputMode={key === 'url' ? 'url' : undefined}
          autoComplete="off"
          value={config[key] ?? ''}
          onChange={(value) => onConfig({ ...config, [key]: value })}
        />
      ))}
      <Field
        id={`${idPrefix}-password`}
        label={passwordSet ? 'Kennwort (gespeichert, leer lassen)' : 'Kennwort'}
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={onPassword}
      />
    </div>
  );
}

export function CertificateBox({ fingerprint, action, disabled, onTrust }: {
  fingerprint: string;
  action: string;
  disabled: boolean;
  onTrust: () => void;
}) {
  return (
    <div role="alert" className="rounded-md border border-line-strong bg-shell-surface px-3 py-3 text-sm">
      <p className="font-semibold">Das Zertifikat des NAS ist nicht öffentlich bestätigt.</p>
      <p className="mt-1">
        Vergleiche den SHA-256-Fingerabdruck mit dem deines NAS. Bisher wurden keine Zugangsdaten gesendet.
      </p>
      <p className="mt-2 break-all font-mono text-xs">{fingerprint}</p>
      <button type="button" disabled={disabled} onClick={onTrust} className={`mt-3 ${SECONDARY}`}>
        {action}
      </button>
    </div>
  );
}
