// Conflict-List-Dialog: zeigt die vom Server ueberrundeten lokalen Feldwerte
// und laesst pro Konflikt entscheiden - die eigenen Werte wieder anwenden
// (reapply, neuer Dirty-Eintrag) oder den Konflikt verwerfen (dismiss).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LicenseFieldName } from '../../../clients/core/src/types';
import { FIELD_LABELS } from '../lib/labels';
import { ConflictService, type ConflictRecord } from '../../../clients/core/src/conflicts';
import type { DesktopDeps } from './LicenseDialog';
import { useBackClose } from '../lib/useBackClose';
import { backdropClose } from '../lib/backdrop';

interface ConflictListProps {
  deps: DesktopDeps;
  /** changed=true, wenn mindestens ein Konflikt bearbeitet wurde. */
  onClosed: (changed: boolean) => void;
  onToast: (message: string, isError: boolean) => void;
}

/** Short, readable value for the local/server columns. */
function valueText(v: unknown): string {
  if (v === null || v === undefined) return '-';
  return String(v);
}

/** Human-readable message; resolve throws plain Errors from the core. */
function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function ConflictList({ deps, onClosed, onToast }: ConflictListProps) {
  const [rows, setRows] = useState<ConflictRecord[] | null>(null);
  // One resolved conflict is enough for the caller to reload; the ref keeps
  // that flag across re-renders.
  const changedRef = useRef(false);
  useBackClose(() => onClosed(changedRef.current));
  const service = useMemo(() => new ConflictService(deps.store, deps.repo), [deps.store, deps.repo]);

  const load = useCallback(async () => {
    setRows(await service.list());
  }, [service]);

  useEffect(() => {
    let alive = true;
    void load().catch((e) => {
      if (alive) onToast(errorText(e), true);
    });
    return () => {
      alive = false;
    };
  }, [load]);

  async function resolve(row: ConflictRecord, action: 'reapply' | 'dismiss' | 'discard', label: string) {
    try {
      await service.resolve(row.id, action);
      changedRef.current = true;
      onToast(`${label}: ${row.license_uuid.slice(0, 8)}`, false);
      await load();
    } catch (e) {
      // The record stays on resolver failures, so nothing is lost silently.
      onToast(errorText(e), true);
    }
  }

  return (
    <div className="fixed inset-0 text-ink z-50 flex items-center justify-center bg-black/40 p-4" {...backdropClose(() => onClosed(changedRef.current))}>
      <div className="flex max-h-[80vh] w-full max-w-3xl flex-col rounded-lg bg-shell-bg shadow-xl">
        <div className="flex items-center justify-between border-b border-line bg-shell-surface px-6 py-3">
          <h2 className="text-base font-semibold text-brand-dark">Konflikte</h2>
          <button
            type="button"
            onClick={() => onClosed(changedRef.current)}
            className="h-9 rounded-md border border-line-strong bg-white px-3 text-sm text-stone-600 hover:bg-shell-hover"
          >
            Schließen
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-4">
          {rows === null ? (
            <p className="py-6 text-center text-sm text-stone-500">Lade ...</p>
          ) : rows.length === 0 ? (
            <p className="py-6 text-center text-sm text-gray-500">Keine offenen Konflikte</p>
          ) : (
            <div className="divide-y divide-line">
              {rows.map((row) => {
                const entries = Object.entries(row.dropped);
                return (
                  <div key={row.id} className="py-4">
                    <p className="text-sm font-medium text-brand-dark">
                      Lizenz {row.license_uuid.slice(0, 8)}
                      <span className="ml-2 text-xs text-stone-400">
                        {new Date(row.created_at).toLocaleString('de-DE')}
                      </span>
                    </p>
                    {row.kind === 'server-deleted' ? (
                      <p className="mt-2 text-sm text-red-700">
                        Diese Lizenz wurde serverseitig gelöscht; die lokalen Einträge und Anhänge bleiben
                        erhalten.
                      </p>
                    ) : entries.length === 0 ? (
                      <p className="mt-2 text-sm text-stone-500">Keine Feldangaben vorhanden.</p>
                    ) : (
                      <table className="mt-2 w-full text-xs">
                        <thead>
                          <tr className="text-left text-stone-500">
                            <th className="py-1 pr-4 font-medium">Feld</th>
                            <th className="py-1 pr-4 font-medium">Lokal</th>
                            <th className="py-1 pr-4 font-medium">Server</th>
                          </tr>
                        </thead>
                        <tbody>
                          {entries.map(([field, pair]) => (
                            <tr key={field} className="align-top">
                              <td className="py-1 pr-4 text-stone-600">{FIELD_LABELS[field as LicenseFieldName] ?? field}</td>
                              <td className="py-1 pr-4 break-all">{valueText(pair.local)}</td>
                              <td className="py-1 pr-4 break-all">{valueText(pair.server)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {row.kind === 'server-deleted' ? (
                        // The core refuses reapply/dismiss for this kind; only
                        // the final delete (discard) is a valid action here.
                        // Discard deletes the locally retained license and its
                        // attachments; the server-side entry is already gone.
                        <button
                          type="button"
                          onClick={() => {
                            if (
                              !window.confirm(
                                'Die lokal zurückgehaltene Kopie dieses Eintrags (inkl. Anhänge) wird dauerhaft gelöscht — nur lokal, serverseitig ist der Eintrag bereits entfernt. Wirklich endgültig entfernen?'
                              )
                            )
                              return;
                            void resolve(row, 'discard', 'Endgültig entfernt');
                          }}
                          className="rounded-md border border-red-300 px-3 py-1.5 text-xs text-red-700 hover:bg-red-50"
                        >
                          Endgültig entfernen
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => void resolve(row, 'reapply', 'Meine Version angewendet')}
                            className="rounded-md border border-line-strong bg-white px-3 py-1.5 text-xs text-stone-600 hover:bg-shell-hover"
                          >
                            Meine Version wieder anwenden
                          </button>
                          <button
                            type="button"
                            onClick={() => void resolve(row, 'dismiss', 'Konflikt verworfen')}
                            className="rounded-md border border-line-strong bg-white px-3 py-1.5 text-xs text-stone-600 hover:bg-shell-hover"
                          >
                            Verwerfen
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
