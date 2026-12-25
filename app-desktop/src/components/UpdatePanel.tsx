// "Nach Updates suchen": content of the settings tab "Update".
// Desktop: checks the signed update manifest on the LiVault homepage and installs a
// newer version; the Tauri updater verifies the signature against the public key
// from tauri.conf.json before installing.
// Android: an APK cannot install itself, so the tab compares the version with the
// same manifest and offers the APK download link (open in the browser, or copy).
import { useCallback, useEffect, useState } from 'react';
import type { InvokeFn } from '../lib/bridge';
import { copyText } from '../lib/clipboard';
import { isAndroid } from '../lib/connect';
import { germanError } from '../lib/errors';

interface UpdateState {
  available: boolean;
  current_version: string;
  new_version: string | null;
  notes: string | null;
  download_url?: string | null;
}

type Phase = 'checking' | 'none' | 'available' | 'installing' | 'done' | 'error';

// The old program keeps running after an update until it is restarted. Its file may already
// be renamed, so a second installation would fail; remembered until the app restarts.
let installed: { renamedTo: string | null } | null = null;

interface UpdatePanelProps {
  invoke: InvokeFn;
}

export function UpdatePanel({ invoke }: UpdatePanelProps) {
  const [phase, setPhase] = useState<Phase>(installed ? 'done' : 'checking');
  const [info, setInfo] = useState<UpdateState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  const [renamedTo, setRenamedTo] = useState<string | null>(installed?.renamedTo ?? null);
  const [installFailed, setInstallFailed] = useState(false);
  const android = isAndroid();

  const check = useCallback(async () => {
    setPhase('checking');
    setInstallFailed(false);
    setError(null);
    try {
      const r = await invoke<UpdateState>('update_check');
      setInfo(r);
      setPhase(r.available ? 'available' : 'none');
    } catch (e) {
      setError(germanError(e));
      setPhase('error');
    }
  }, [invoke]);

  useEffect(() => {
    if (!installed) void check();
  }, [check]);

  const openDownload = async () => {
    if (!info?.download_url) return;
    setLinkMessage(null);
    try {
      await invoke('update_open_download', { url: info.download_url });
    } catch {
      setLinkMessage('Der Link konnte nicht geöffnet werden. Kopiere ihn und öffne ihn im Browser.');
    }
  };

  const copyLink = async () => {
    if (!info?.download_url) return;
    setLinkMessage((await copyText(info.download_url)) ? 'Link kopiert.' : 'Kopieren fehlgeschlagen.');
  };

  const install = async () => {
    setPhase('installing');
    setError(null);
    try {
      // On a Linux AppImage the updated file is renamed to the new version.
      installed = { renamedTo: (await invoke<string | null>('update_install')) ?? null };
      setRenamedTo(installed.renamedTo);
      setPhase('done');
    } catch (e) {
      setInstallFailed(true);
      setError(e instanceof Error ? e.message : String(e));
      setPhase('error');
    }
  };

  return (
    <div className="flex flex-col gap-3 px-6 pt-4 pb-6 text-sm text-stone-700">
      <p className="text-xs text-stone-500">
        {android
          ? 'Prüft online, ob es eine neuere Version gibt. Auf Android installierst du die neue APK selbst über die vorhandene App; deine Daten bleiben erhalten.'
          : 'Prüft online auf eine neue Version. Updates sind signiert; die App prüft die Signatur vor der Installation.'}
      </p>
      {phase === 'checking' && <p>Es wird nach einer neuen Version gesucht ...</p>}
      {phase === 'none' && (
        <p>Du hast die aktuelle Version{info ? ` (${info.current_version})` : ''}. Es gibt keine neuere.</p>
      )}
      {phase === 'available' && info && (
        <>
          <p>
            Neue Version <strong>{info.new_version}</strong> verfügbar (installiert: {info.current_version}).
          </p>
          {info.notes && <p className="whitespace-pre-line text-xs text-stone-500">{info.notes}</p>}
          {android ? (
            info.download_url && (
              <p className="break-all rounded-md bg-shell-hover px-3 py-2 text-xs text-stone-600 select-all">
                {info.download_url}
              </p>
            )
          ) : (
            <p className="text-xs text-stone-500">
              Die Datei wird heruntergeladen und installiert. Danach die App neu starten. Deine Daten bleiben erhalten.
            </p>
          )}
        </>
      )}
      {phase === 'installing' && <p>Das Update wird geladen und installiert. Bitte warten ...</p>}
      {phase === 'done' && (
        <p>
          Das Update ist installiert.{' '}
          {renamedTo
            ? `Die Datei heißt jetzt ${renamedTo}. Bitte die App einmal beenden und mit diesem Namen neu starten.`
            : 'Falls die App nicht von selbst neu startet, bitte einmal beenden und neu öffnen.'}
        </p>
      )}
      {phase === 'error' && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-red-700" role="alert">
          <p>
            {installFailed
              ? 'Das Update konnte nicht installiert werden. Bitte die App neu starten und es noch einmal versuchen.'
              : 'Die Update-Suche ist fehlgeschlagen. Die Update-Quelle ist nicht erreichbar oder liefert noch keine Version.'}
          </p>
          {error && <p className="mt-1 break-all text-xs">{error}</p>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {(phase === 'none' || phase === 'error') && (
          <button
            type="button"
            onClick={() => void check()}
            className="h-9 rounded-md border border-line-strong bg-white px-4 text-sm text-stone-600 hover:bg-shell-hover"
          >
            Nach Updates suchen
          </button>
        )}
        {phase === 'available' && !android && (
          <button
            type="button"
            onClick={() => void install()}
            className="h-9 rounded-md bg-brand px-4 text-sm font-medium text-white hover:bg-brand-dark"
          >
            Jetzt installieren
          </button>
        )}
        {phase === 'available' && android && info?.download_url && (
          <>
            <button
              type="button"
              onClick={() => void openDownload()}
              className="h-9 rounded-md bg-brand px-4 text-sm font-medium text-white hover:bg-brand-dark"
            >
              APK herunterladen
            </button>
            <button
              type="button"
              onClick={() => void copyLink()}
              className="h-9 rounded-md border border-line-strong bg-white px-4 text-sm text-stone-600 hover:bg-shell-hover"
            >
              Link kopieren
            </button>
          </>
        )}
      </div>
      {linkMessage && (
        <p className="text-xs text-stone-500" role="status">
          {linkMessage}
        </p>
      )}
      {phase === 'available' && android && (
        <p className="text-xs text-stone-500">
          Nach dem Download die Datei öffnen und „Installieren“ bestätigen. Android fragt beim ersten Mal, ob der
          Browser Apps installieren darf.
        </p>
      )}
    </div>
  );
}
