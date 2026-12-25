// License dialog: modal (plain overlay) for all license fields plus an
// attachments tab (upload, open, save as, remove). A new entry can collect files
// before its first save; saving writes the entry and closes the dialog. Works offline
// against the local repository only; attachment bytes are kept locally, so
// ensureAttachmentContent never needs the (still missing) server API.
import { useEffect, useRef, useState } from 'react';
import type { ServerApi } from '../../../clients/core/src/api';
import { ensureAttachmentContent } from '../../../clients/core/src/attachments';
import { LocalRepository, type LocalAttachment } from '../../../clients/core/src/repository';
import type { SqlStore } from '../../../clients/core/src/store';
import type { LicenseFieldName } from '../../../clients/core/src/types';
import { bytesToBase64, type InvokeFn } from '../lib/bridge';
import { useBackClose } from '../lib/useBackClose';
import { backdropClose } from '../lib/backdrop';
import { copyText } from '../lib/clipboard';
import { FIELD_LABELS as LABELS } from '../lib/labels';
import { changedFields, formValues, type FormValues } from '../lib/licenseForm';
import { BILLING_CYCLES, CURRENCIES, LICENSE_TYPES } from '../../../app/src/shared/fields';

export type DesktopDeps = {
  store: SqlStore;
  repo: LocalRepository;
  api: ServerApi;
};

interface LicenseDialogProps {
  deps: DesktopDeps;
  invoke: InvokeFn;
  /** Edit target; null creates a new entry. */
  licenseUuid: string | null;
  /** Called when the dialog goes away; changed = something was written to the local database. */
  onClosed: (changed: boolean) => void;
}

interface PendingFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

const DATE_FIELDS: readonly LicenseFieldName[] = ['purchase_date', 'expiry_date'];
const SECRET_FIELDS: readonly LicenseFieldName[] = ['password', 'two_fa_secret'];
const LONG_FIELDS: readonly LicenseFieldName[] = ['installed_on', 'license_key', 'additional_key', 'notes'];
const SUGGESTED = ['vendor', 'category'] as const;

const PLACEHOLDERS: Partial<Record<LicenseFieldName, string>> = {
  description: 'z.B. Microsoft Office 365',
  vendor: 'z.B. Microsoft',
  price_cents: 'z.B. 59,99',
  installed_on: 'Ein Gerät je Zeile',
  product: 'Falls es vom Namen abweicht',
  two_fa_secret: 'Geheimnis oder otpauth://-Link',
  notes: 'Zusätzliche Notizen ...',
};

// Essentials first, then keys and credentials, then what is rarely needed.
const SECTIONS: { title: string | null; fields: LicenseFieldName[] }[] = [
  {
    title: null,
    fields: [
      'description', 'vendor', 'category', 'license_type', 'purchase_date', 'expiry_date', 'price_cents', 'status',
      'installations_count', 'installed_on',
    ],
  },
  { title: 'Schlüssel und Zugang', fields: ['license_key', 'additional_key', 'username', 'password', 'two_fa_secret', 'download_url'] },
  {
    title: 'Weitere Angaben',
    fields: ['product', 'version', 'registered_name', 'email', 'order_number', 'icon', 'notes', 'is_archived'],
  },
];

const INPUT = 'w-full rounded-md border border-line-strong bg-white px-3 py-2 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand';
const SELECT = `${INPUT} h-[38px]`;
const FIELD_BUTTON = 'shrink-0 rounded-md border border-line-strong bg-white px-3 text-sm text-stone-600 hover:bg-shell-hover disabled:opacity-50';

function formatSize(size: number | null): string {
  if (size === null) return '-';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

const ICONS = {
  save: 'M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 3v5h8V3M7 21v-7h10v7',
  cancel: 'M6 6l12 12M18 6L6 18',
  delete: 'M4 7h16M9 7V4h6v3M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13M10 11v6M14 11v6',
};

/** Phones show the symbol only; the text stays in place for screen readers. */
function ActionLabel({ icon, children }: { icon: keyof typeof ICONS; children: string }) {
  return (
    <>
      <svg viewBox="0 0 24 24" className="h-5 w-5 md:hidden" aria-hidden="true">
        <path d={ICONS[icon]} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="sr-only md:not-sr-only">{children}</span>
    </>
  );
}

export function LicenseDialog({ deps, invoke, licenseUuid, onClosed }: LicenseDialogProps) {
  const { repo } = deps;
  // Create mode closes after saving. Only if attaching the collected files fails midway
  // does the dialog turn into an edit dialog for the entry that already exists.
  const [currentUuid, setCurrentUuid] = useState<string | null>(licenseUuid);
  const [values, setValues] = useState<FormValues>(() => formValues(null));
  const [initial, setInitial] = useState<FormValues>(() => formValues(null));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Attachments are written at once, so even a cancelled dialog can have changed data.
  const wrote = useRef(false);
  const [tab, setTab] = useState<'details' | 'attachments'>('details');
  // Secret fields: masked by default; an <input type="password"> cannot be copied from, so
  // the dialog offers its own show/copy buttons.
  const [shown, setShown] = useState<LicenseFieldName | null>(null);
  const [copyState, setCopyState] = useState<{ field: LicenseFieldName; ok: boolean } | null>(null);
  const [suggestions, setSuggestions] = useState<Record<(typeof SUGGESTED)[number], string[]>>({ vendor: [], category: [] });

  const setValue = (field: LicenseFieldName, value: string) =>
    setValues((prev) => ({ ...prev, [field]: value }));

  // Files chosen before the first save (create mode only); written together with the entry.
  const [pending, setPending] = useState<PendingFile[]>([]);

  const dirty = JSON.stringify(values) !== JSON.stringify(initial) || pending.length > 0;

  function handleClose() {
    if (!dirty || window.confirm('Ungespeicherte Änderungen verwerfen?')) onClosed(wrote.current);
  }
  useBackClose(handleClose);

  useEffect(() => {
    let alive = true;
    (async () => {
      // Full row from the database, so the form holds every column value.
      const license = currentUuid ? await repo.getLicense(currentUuid) : null;
      if (!alive) return;
      const v = formValues(license);
      setValues(v);
      setInitial(v);
      const [vendor, category] = await Promise.all(SUGGESTED.map((f) => repo.listValues(f)));
      if (alive) setSuggestions({ vendor, category });
    })().catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [currentUuid, repo]);

  // ---- save / delete ----
  async function handleSave() {
    // Nothing changed: leave without a write, which would only create a needless sync change.
    if (currentUuid && !dirty) {
      onClosed(wrote.current);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const fields = changedFields(values, initial, currentUuid === null);
      if (currentUuid) {
        if (Object.keys(fields).length > 0) await repo.updateLicense(currentUuid, fields);
        wrote.current = true;
        // Leftovers of a create that failed while attaching: retry them with this save.
        if (pending.length > 0) {
          let added = 0;
          try {
            for (const file of pending) {
              await repo.addAttachment(currentUuid, file);
              added += 1;
            }
          } catch (e) {
            // Keep only the files that are still open, so the next try adds none twice.
            setPending(pending.slice(added));
            setAttachments(await repo.listAttachments(currentUuid));
            throw e;
          }
        }
        onClosed(wrote.current);
      } else {
        const saved = await repo.createLicense(fields);
        wrote.current = true;
        let added = 0;
        try {
          for (const file of pending) {
            await repo.addAttachment(saved.uuid, file);
            added += 1;
          }
        } catch (e) {
          // The entry exists now: continue as edit dialog with the files that are still open.
          setCurrentUuid(saved.uuid);
          setPending(pending.slice(added));
          setError(`Eintrag gespeichert, aber ein Anhang konnte nicht angehängt werden: ${String(e)}`);
          return;
        }
        onClosed(wrote.current);
        return;
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!currentUuid) return;
    if (!window.confirm('Diesen Eintrag wirklich löschen?')) return;
    setBusy(true);
    try {
      await repo.deleteLicense(currentUuid);
      wrote.current = true;
      onClosed(wrote.current);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  // ---- attachments ----
  const [attachments, setAttachments] = useState<LocalAttachment[]>([]);
  // Loaded contents per attachment uuid (used for the blob URL and export).
  const [contents, setContents] = useState<Record<string, Uint8Array>>({});
  const [blobUrls, setBlobUrls] = useState<Record<string, string>>({});
  const [note, setNote] = useState<string | null>(null);
  const objectUrls = useRef<string[]>([]);

  useEffect(
    () => () => {
      for (const url of objectUrls.current) URL.revokeObjectURL(url);
      objectUrls.current = [];
    },
    [],
  );

  // Attachments live on a saved license only.
  useEffect(() => {
    let alive = true;
    if (!currentUuid) {
      setAttachments([]);
      return () => {
        alive = false;
      };
    }
    (async () => {
      const list = await repo.listAttachments(currentUuid);
      if (alive) setAttachments(list);
    })().catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [currentUuid, repo]);

  async function ensureBytes(att: LocalAttachment): Promise<Uint8Array | null> {
    const cached = contents[att.uuid];
    if (cached) return cached;
    // Locally every attachment carries its content; the (still absent) server
    // API is never touched here.
    const bytes = await ensureAttachmentContent(deps, att.uuid);
    setContents((prev) => ({ ...prev, [att.uuid]: bytes }));
    return bytes;
  }

  async function handleUpload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const picked: PendingFile[] = [];
      for (const file of Array.from(files)) {
        picked.push({ name: file.name, mimeType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
      }
      if (!currentUuid) {
        // New entry: keep the files until it is saved.
        setPending((prev) => [...prev, ...picked]);
        return;
      }
      for (const file of picked) {
        await repo.addAttachment(currentUuid, file);
        wrote.current = true;
      }
      setAttachments(await repo.listAttachments(currentUuid));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function openAttachment(att: LocalAttachment) {
    setNote(null);
    setBusy(true);
    try {
      const bytes = await ensureBytes(att);
      if (!bytes) return;
      // The store hands back a plain byte view; copy it into a real
      // ArrayBuffer copy so the Blob constructor accepts the part.
      const url = URL.createObjectURL(
        new Blob([bytes.slice().buffer as ArrayBuffer], {
          type: att.mime_type || 'application/octet-stream',
        }),
      );
      objectUrls.current.push(url);
      setBlobUrls((prev) => ({ ...prev, [att.uuid]: url }));
      const link = document.createElement('a');
      link.href = url;
      link.download = att.original_name;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveAttachmentToDisk(att: LocalAttachment) {
    setNote(null);
    setBusy(true);
    try {
      const bytes = await ensureBytes(att);
      if (!bytes) return;
      // Desktop: system "save as" dialog; Android: straight into Downloads. null = cancelled.
      const path = await invoke<string | null>('save_attachment_as', {
        filename: att.original_name,
        // Tauri 2 maps top-level command arguments to camelCase.
        bodyB64: bytesToBase64(bytes),
      });
      setNote(path === null ? 'Speichern abgebrochen' : `Gespeichert: ${path}`);
    } catch (e) {
      setNote(`Fehler: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function removeAttachment(att: LocalAttachment) {
    if (!window.confirm('Diesen Anhang wirklich entfernen?')) return;
    setBusy(true);
    setError(null);
    try {
      await repo.removeAttachment(att.uuid);
      wrote.current = true;
      if (currentUuid) setAttachments(await repo.listAttachments(currentUuid));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // ---- render ----
  const choice = (field: LicenseFieldName, options: readonly (readonly [string, string])[], className: string, label?: string) => (
    <select id={label ? undefined : `field-${field}`} aria-label={label} value={values[field]} onChange={(e) => setValue(field, e.target.value)} className={className}>
      {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </select>
  );

  function control(field: LicenseFieldName) {
    const common = {
      id: `field-${field}`,
      value: values[field],
      placeholder: PLACEHOLDERS[field],
      onChange: (e: { target: { value: string } }) => setValue(field, e.target.value),
    };
    if (field === 'license_type') {
      return choice(field, [['', 'Ohne Angabe'], ...LICENSE_TYPES.map((t) => [t.id, `${t.label} (${t.hint})`] as const)], SELECT);
    }
    if (field === 'status') {
      // "Abgelaufen" follows from the date; it is only listed for older entries that still have it.
      return choice(field, [
        ['active', 'Aktiv'], ['pending', 'Ausstehend'],
        ...(initial.status === 'expired' ? [['expired', 'Abgelaufen'] as const] : []),
      ], SELECT);
    }
    if (field === 'price_cents') {
      const currencies = [...new Set<string>([...CURRENCIES, values.currency])];
      return (
        <div className="flex gap-2">
          <input {...common} inputMode="decimal" className={`${INPUT} min-w-0 flex-1`} />
          {choice('currency', currencies.map((c) => [c, c]), `${SELECT} !w-20 shrink-0 !px-2`, 'Währung')}
          {values.license_type === 'subscription' && choice(
            'billing_cycle', [['', 'Zahlweise'], ...BILLING_CYCLES.map((c) => [c.id, c.label] as const)], `${SELECT} !w-28 shrink-0 !px-2`, 'Zahlweise')}
        </div>
      );
    }
    if (LONG_FIELDS.includes(field)) return <textarea {...common} rows={field === 'notes' ? 4 : 2} className={INPUT} />;
    if (SECRET_FIELDS.includes(field)) {
      const visible = shown === field;
      const copied = copyState?.field === field ? copyState : null;
      return (
        <div className="flex gap-2">
          <input {...common} type={visible ? 'text' : 'password'} autoComplete="off" className={`${INPUT} min-w-0 flex-1`} />
          <button type="button" aria-label={`${LABELS[field]} ${visible ? 'verbergen' : 'anzeigen'}`} onClick={() => setShown(visible ? null : field)} className={FIELD_BUTTON}>
            {visible ? 'Verbergen' : 'Anzeigen'}
          </button>
          {field === 'password' && (
            <button
              type="button"
              disabled={values[field] === ''}
              onClick={async () => {
                setCopyState({ field, ok: await copyText(values[field]) });
                window.setTimeout(() => setCopyState(null), 2000);
              }}
              className={FIELD_BUTTON}
            >
              {copied ? (copied.ok ? 'Kopiert' : 'Fehlgeschlagen') : 'Kopieren'}
            </button>
          )}
        </div>
      );
    }
    const list = field === 'vendor' || field === 'category' ? suggestions[field] : null;
    const type = field === 'installations_count' ? 'number' : DATE_FIELDS.includes(field) ? 'date' : 'text';
    return (
      <>
        <input {...common} type={type} min={type === 'number' ? 1 : undefined} list={list ? `list-${field}` : undefined} className={INPUT} />
        {list && <datalist id={`list-${field}`}>{list.map((v) => <option key={v} value={v} />)}</datalist>}
      </>
    );
  }

  function renderField(field: LicenseFieldName) {
    if (field === 'is_archived') {
      return (
        <label key={field} className="flex min-h-11 select-none items-center gap-2 text-sm md:min-h-9">
          <input type="checkbox" checked={values[field] === '1'} onChange={(e) => setValue(field, e.target.checked ? '1' : '0')} className="h-4 w-4 accent-brand" />
          {LABELS[field]}
        </label>
      );
    }
    return (
      <div key={field} className={field === 'notes' ? 'sm:col-span-2' : undefined}>
        <label htmlFor={`field-${field}`} className="mb-1 block text-sm font-medium text-stone-600">{LABELS[field]}</label>
        {control(field)}
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 md:p-4" {...backdropClose(handleClose)}>
      <div className="flex h-full w-full flex-col bg-shell-bg shadow-xl md:h-auto md:max-h-[90vh] md:max-w-3xl md:rounded-lg">
        {/* Header with view tabs */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-shell-surface px-4 py-3 md:px-6">
          <h2 className="mr-auto text-base font-semibold text-brand-dark md:mr-0">
            {currentUuid ? 'Eintrag bearbeiten' : 'Neuer Eintrag'}
          </h2>
          <div className="order-last flex overflow-hidden rounded-md border border-line-strong md:order-none">
            {(['details', 'attachments'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                className={`px-4 py-2.5 text-sm md:px-3 md:py-1.5 ${
                  tab === t ? 'bg-brand text-white' : 'bg-white text-stone-600 hover:bg-shell-hover'
                }`}
              >
                {t === 'details'
                  ? 'Details'
                  : `Anhänge${attachments.length + pending.length ? ` (${attachments.length + pending.length})` : ''}`}
              </button>
            ))}
          </div>
          <div className="flex gap-2 md:ml-auto">
            <button
              type="button"
              onClick={handleClose}
              disabled={busy}
              title="Abbrechen"
              className="flex h-11 w-11 items-center justify-center rounded-md border border-line-strong bg-white text-sm text-stone-600 hover:bg-shell-hover disabled:opacity-50 md:h-9 md:w-auto md:px-3"
            >
              <ActionLabel icon="cancel">Abbrechen</ActionLabel>
            </button>
            {/* Submits the form, so Enter in a field keeps working. On the attachments tab the
                form is not mounted and the button saves directly. */}
            <button
              type="submit"
              form="license-form"
              onClick={tab === 'details' ? undefined : () => void handleSave()}
              disabled={busy}
              title="Speichern"
              className="flex h-11 w-11 items-center justify-center rounded-md bg-brand text-sm font-medium text-white hover:bg-brand-dark disabled:opacity-50 md:h-9 md:w-auto md:px-4"
            >
              <ActionLabel icon="save">Speichern</ActionLabel>
            </button>
          </div>
        </div>

        {error && (
          <div className="mx-6 mt-3 rounded-md border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
            {error}
          </div>
        )}

        {tab === 'details' ? (
          <form
            id="license-form"
            className="flex-1 overflow-y-auto px-6 py-4"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
          >
            {SECTIONS.map(({ title, fields }) => (
              <section key={title ?? 'main'} aria-label={title ?? 'Allgemein'} className={title ? 'mt-5 border-t border-line pt-4' : undefined}>
                {title && <h3 className="mb-3 text-sm font-semibold">{title}</h3>}
                <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">{fields.map(renderField)}</div>
              </section>
            ))}

            {/* Footer actions */}
            <div className="mt-5 flex min-h-9 items-center gap-3 border-t border-line pt-4">
              {currentUuid && (
                <button
                  type="button"
                  onClick={() => void handleDelete()}
                  disabled={busy}
                  title="Löschen"
                  className="flex h-11 w-11 items-center justify-center rounded-md border border-red-300 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50 md:h-9 md:w-auto md:px-4"
                >
                  <ActionLabel icon="delete">Löschen</ActionLabel>
                </button>
              )}
              {dirty && <span className="text-xs text-stone-500">Ungespeicherte Änderungen</span>}
              {busy && <span className="text-xs text-stone-500">Bitte warten ...</span>}
            </div>
          </form>
        ) : (
          <div className="flex-1 overflow-y-auto px-6 py-4">
            <>
                <div className="mb-3">
                  <label className="inline-block cursor-pointer rounded-md border border-line-strong bg-white px-3 py-1.5 text-sm text-stone-600 hover:bg-shell-hover">
                    Anhänge hochladen
                    <input
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        void handleUpload(e.target.files);
                        // Lets the same file be picked again next round.
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {currentUuid && (
                    <p className="mt-2 text-sm text-stone-600">
                      Hinzufügen und Entfernen gilt sofort, auch wenn du danach abbrichst.
                    </p>
                  )}
                </div>

                {!currentUuid || pending.length > 0 ? (
                  <div className="divide-y divide-line">
                    {pending.map((file, i) => (
                      <div key={`${file.name}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2 text-sm">
                        <span className="min-w-0 basis-full truncate md:flex-1 md:basis-0">{file.name}</span>
                        <span className="w-20 shrink-0 text-gray-500">{formatSize(file.bytes.length)}</span>
                        <span className="text-xs text-stone-500">wird mit dem Eintrag gespeichert</span>
                        <button
                          type="button"
                          onClick={() => setPending((prev) => prev.filter((_, j) => j !== i))}
                          disabled={busy}
                          className="rounded-md border border-red-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"
                        >
                          Entfernen
                        </button>
                      </div>
                    ))}
                    {pending.length === 0 && (
                      <p className="py-6 text-center text-sm text-gray-500">
                        Dateien hier auswählen, sie werden beim Speichern des Eintrags angehängt.
                      </p>
                    )}
                  </div>
                ) : null}

                {attachments.length === 0 ? (
                  currentUuid && pending.length === 0 ? (
                    <p className="py-6 text-center text-sm text-gray-500">Keine Anhänge</p>
                  ) : null
                ) : (
                  <div className="divide-y divide-line">
                    {attachments.map((att) => (
                      <div key={att.uuid} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2 text-sm">
                        <span className="min-w-0 basis-full truncate md:flex-1 md:basis-0">{att.original_name}</span>
                        <span className="w-20 shrink-0 text-gray-500">{formatSize(att.file_size)}</span>
                        {blobUrls[att.uuid] ? (
                          // Blob URL of the loaded bytes, kept for later clicks.
                          <a
                            href={blobUrls[att.uuid]}
                            download={att.original_name}
                            rel="noopener"
                            className="text-brand-dark underline"
                          >
                            Öffnen
                          </a>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void openAttachment(att)}
                            disabled={busy}
                            className="text-brand-dark underline disabled:opacity-50"
                          >
                            Öffnen
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void saveAttachmentToDisk(att)}
                          disabled={busy}
                          className="rounded-md border border-line-strong bg-white px-2 py-1 text-xs text-stone-600 hover:bg-shell-hover disabled:opacity-50"
                        >
                          Speichern unter ...
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeAttachment(att)}
                          disabled={busy}
                          title="Anhang entfernen"
                          className="rounded-md border border-red-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"
                        >
                          Entfernen
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {note && <p className="mt-3 break-all text-xs text-stone-600">{note}</p>}
            </>
          </div>
        )}
      </div>
    </div>
  );
}
