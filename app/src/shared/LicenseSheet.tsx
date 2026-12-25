// Read view of one license, in both designs. Used by the web app and the clients;
// each supplies its own actions, clipboard and attachment handling.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Design } from './design';
import { LicenseTile } from './LicenseTable';
import { deviceList, formatPrice, installationsLabel, typeLabel } from './fields';
import { parseTotp, totpCode, totpSecondsLeft } from './totp';
import {
  daysLeft, expiryDay, formatDay, rosettePath, subtitleParts, termLabel, termSentence, termTone, todayUtc, weavePath, webUrl, yearCalendar,
  type LicenseView,
} from './visuals';

export interface SheetAttachment {
  key: string;
  name: string;
  size: number | null;
  onOpen: () => void;
}

interface LicenseSheetProps {
  design: Design;
  /** Null shows the hint to choose an entry. Mount with a `key` per entry. */
  license: LicenseView | null;
  actions?: ReactNode;
  attachments?: SheetAttachment[];
  /** Resolves to true when the text really reached the clipboard. */
  onCopy: (text: string) => Promise<boolean>;
  /** False hides everything that could be copied. */
  copyEnabled?: boolean;
  /** The clients cannot open web pages from their window and show the address as text. */
  links?: boolean;
}

const STATUS: Record<string, string> = { active: 'Aktiv', expired: 'Abgelaufen', pending: 'Ausstehend' };

/** Calendar design: always visible; everything else is folded. */
const FIRST_FACTS = ['Lizenzart', 'Preis', 'Kategorie', 'Benutzername', 'Kennwort', '2FA-Code'];
const YEAR_COLUMNS = 'grid-cols-[repeat(auto-fill,minmax(140px,1fr))]';

/** Class for the sheet's secondary buttons, so both shells look the same. */
export const SHEET_BUTTON =
  'inline-flex min-h-10 items-center justify-center rounded-md border border-line-strong bg-white px-3 text-sm font-medium text-ink hover:bg-shell-hover disabled:opacity-50';
export const SHEET_BUTTON_DANGER =
  'inline-flex min-h-10 items-center justify-center rounded-md border border-red-300 bg-white px-3 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50';

const text = (value: unknown) => String(value ?? '').trim();

function formatSize(size: number | null): string {
  if (size === null) return '';
  if (size < 1024) return `${size} B`;
  return size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function Calendar({ end, tone }: { end: number | null; tone: string }) {
  const today = todayUtc();
  const [wide, narrow] = useMemo(() => [yearCalendar(end, today, true), yearCalendar(end, today, false)], [end, today]);
  const rest = tone === 'none' ? 'fill-brand/35' : tone === 'soon' ? 'fill-orange-600' : 'fill-brand';
  const swatch = tone === 'none' ? 'bg-brand/35' : tone === 'soon' ? 'bg-orange-600' : 'bg-brand';
  const svg = (c: typeof wide) => (
    <svg viewBox={`-2 -2 ${c.width + 4} ${c.height + 4}`} className="block h-auto w-full" aria-hidden="true">
      <path d={c.past} className="fill-line-strong/50" />
      <path d={c.rest} className={rest} />
      <path d={c.today} className="fill-ink stroke-ink" strokeWidth="3" />
    </svg>
  );
  return (
    <div>
      <div className="lv-calendar-wide">
        <div aria-hidden="true" className="relative h-6 text-sm text-gray-600">
          {wide.months.map((m) => (
            <span key={m.left} className="absolute" style={{ left: `${m.left}%` }}>{m.label}</span>
          ))}
        </div>
        {svg(wide)}
      </div>
      <div className="lv-calendar-narrow">{svg(narrow)}</div>
      <ul className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm text-gray-700">
        {wide.past && <li className="flex items-center gap-2"><span className="h-3 w-3 bg-line-strong/50" />Vergangen</li>}
        {wide.today && <li className="flex items-center gap-2"><span className="h-3 w-3 bg-ink" />Heute</li>}
        {wide.rest && (
          <li className="flex items-center gap-2">
            <span className={`h-3 w-3 ${swatch}`} />
            {end === null ? 'Kein Ablaufdatum hinterlegt' : `Gültig bis ${formatDay(new Date(end).toISOString())}`}
          </li>
        )}
      </ul>
    </div>
  );
}

/** Current one-time code; mounted only while an entry with a secret is shown. */
function TwoFactorCode({ secret, copied, onCopy }: { secret: string; copied: boolean; onCopy: (code: string) => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const totp = useMemo(() => {
    try {
      return parseTotp(secret);
    } catch {
      return null;
    }
  }, [secret]);
  if (!totp) return <span>Geheimnis nicht lesbar</span>;
  const code = totpCode(totp, now);
  return (
    <span className="flex flex-wrap items-center gap-x-2">
      <span className="text-lg tabular-nums tracking-wide">{code.slice(0, code.length / 2)} {code.slice(code.length / 2)}</span>
      <span className="text-sm font-normal tabular-nums text-gray-600">noch {totpSecondsLeft(totp, now)} s</span>
      {/* Computed again on the click: the shown one may be a second old. */}
      <button type="button" aria-label="2FA-Code kopieren" onClick={() => onCopy(totpCode(totp, Date.now()))} className="min-h-8 rounded px-1 text-sm font-medium text-brand underline underline-offset-4">
        {copied ? 'Kopiert' : 'Kopieren'}
      </button>
    </span>
  );
}

export function LicenseSheet({ design, license, actions, attachments = [], onCopy, copyEnabled = true, links = true }: LicenseSheetProps) {
  const [copied, setCopied] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  // The key shapes the pattern. Where it is hidden, the name has to do.
  const seed = (copyEnabled && text(license?.license_key)) || text(license?.description);
  const art = useMemo(
    () => (design === 'classic' && license ? { rosette: rosettePath(seed), weave: weavePath(seed) } : null),
    [design, license, seed],
  );

  if (!license) {
    return (
      <div className="flex h-full items-center justify-center bg-shell-surface p-6 text-center text-gray-600">
        Wähle eine Lizenz aus der Liste
      </div>
    );
  }

  const copy = async (field: string, value: string) => {
    if (!(await onCopy(value))) return;
    setCopied(field);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 2000);
  };
  const smallCopy = (field: string, label: string, value: string) => (
    <button type="button" aria-label={`${label} kopieren`} onClick={() => void copy(field, value)} className="min-h-8 shrink-0 rounded px-1 text-sm font-medium text-brand underline underline-offset-4">
      {copied === field ? 'Kopiert' : 'Kopieren'}
    </button>
  );

  const name = text(license.description) || 'Ohne Namen';
  const days = daysLeft(license);
  const tone = termTone(days);
  const key = text(license.license_key);
  const keySize = key.length <= 25 ? 'text-2xl font-semibold tracking-wide' : key.length <= 45 ? 'text-lg font-semibold' : 'max-h-40 overflow-y-auto whitespace-pre-wrap text-sm';
  const url = links ? webUrl(license.download_url) : null;

  const facts: { label: string; value: ReactNode }[] = [];
  const add = (label: string, value: unknown, node?: ReactNode) => {
    if (text(value)) facts.push({ label, value: node ?? text(value) });
  };
  add('Lizenzart', typeLabel(license.license_type));
  add('Preis', formatPrice(license.price_cents, license.currency, license.billing_cycle));
  add('Gekauft am', license.purchase_date, formatDay(license.purchase_date));
  add('Gültig bis', license.expiry_date, formatDay(license.expiry_date));
  add('Status', license.status, STATUS[text(license.status)] ?? text(license.status));
  add('Kategorie', license.category);
  if (copyEnabled) {
    add('Benutzername', license.username, (
      <span className="flex flex-wrap items-center gap-x-2">{text(license.username)}{smallCopy('username', 'Benutzername', text(license.username))}</span>
    ));
    add('Kennwort', license.password, (
      <span className="flex flex-wrap items-center gap-x-2">
        <span>{showPassword ? String(license.password) : '••••••••'}</span>
        <button type="button" onClick={() => setShowPassword((v) => !v)} className="min-h-8 rounded px-1 text-sm font-medium text-brand underline underline-offset-4">
          {showPassword ? 'Verbergen' : 'Anzeigen'}
        </button>
        {smallCopy('password', 'Kennwort', String(license.password))}
      </span>
    ));
  }
  const secret = text(license.two_fa_secret);
  if (secret && copyEnabled) {
    add('2FA-Code', secret, <TwoFactorCode secret={secret} copied={copied === 'totp'} onCopy={(code) => void copy('totp', code)} />);
  } else if (secret || Number(license.two_fa_enabled) === 1) add('Zwei-Faktor', 'Aktiviert');
  add('Registriert auf', license.registered_name);
  add('E-Mail', license.email, links ? <a href={`mailto:${text(license.email)}`} className="text-brand underline underline-offset-4">{text(license.email)}</a> : undefined);
  const devices = deviceList(license.installed_on);
  add('Installationen', installationsLabel(license.installed_on, license.installations_count), devices.length > 0 ? (
    <>
      {installationsLabel(license.installed_on, license.installations_count)}
      <span className="block whitespace-pre-line font-normal text-gray-700">{devices.join('\n')}</span>
    </>
  ) : undefined);
  add('Bestellnummer', license.order_number);

  const keyBlock = key && copyEnabled && (
    <div className="min-w-0">
      <p className="text-sm text-gray-600">Lizenzschlüssel</p>
      <p className={`mt-1 tabular-nums [overflow-wrap:anywhere] ${keySize}`}>{key}</p>
    </div>
  );
  const copyButton = key && copyEnabled && (
    <button type="button" onClick={() => void copy('key', key)} className="min-h-12 min-w-52 rounded-md bg-brand px-5 font-semibold text-white hover:bg-brand-dark focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
      {copied === 'key' ? 'In der Zwischenablage' : 'Schlüssel kopieren'}
    </button>
  );
  const locked = !copyEnabled && (
    <p className="select-none rounded-md border border-line bg-white px-3 py-2 text-sm text-gray-700">
      Kopieren ist deaktiviert. Schlüssel, Zugangsdaten und Anmerkungen sind ausgeblendet.
    </p>
  );
  const factList = (shown: typeof facts, columns: string) => shown.length > 0 && (
    <dl className={`grid gap-x-5 gap-y-4 ${columns}`}>
      {shown.map((f) => (
        <div key={f.label} className="min-w-0">
          <dt className="text-sm text-gray-600">{f.label}</dt>
          <dd className="mt-0.5 font-medium [overflow-wrap:anywhere]">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
  const more = (
    <>
      {copyEnabled && text(license.additional_key) && (
        <div>
          <p className="flex items-center justify-between text-sm text-gray-600">Zusätzlicher Schlüssel{smallCopy('additional', 'Zusätzlichen Schlüssel', text(license.additional_key))}</p>
          <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-medium">{text(license.additional_key)}</p>
        </div>
      )}
      {text(license.download_url) && (
        <div className="min-w-0">
          <p className="text-sm text-gray-600">Download</p>
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="copy-url font-medium text-brand underline underline-offset-4 [overflow-wrap:anywhere]">{url}</a>
          ) : (
            <p className="font-medium [overflow-wrap:anywhere]">{text(license.download_url)} {copyEnabled && smallCopy('url', 'Adresse', text(license.download_url))}</p>
          )}
        </div>
      )}
      {copyEnabled && text(license.notes) && (
        <div>
          <p className="text-sm text-gray-600">Anmerkungen</p>
          <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{text(license.notes)}</p>
        </div>
      )}
      {attachments.length > 0 && (
        <div>
          <p className="text-sm text-gray-600">Anhänge</p>
          <ul className="mt-1 flex flex-col gap-1">
            {attachments.map((a) => (
              <li key={a.key}>
                <button type="button" onClick={a.onOpen} className="flex min-h-10 w-full items-center justify-between gap-3 rounded-md bg-shell-hover px-3 text-left hover:bg-brand-soft">
                  <span className="truncate font-medium text-brand">{a.name}</span>
                  <span className="shrink-0 text-sm text-gray-600">{formatSize(a.size)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
  const product = [...subtitleParts(license), text(license.version) && `Version ${text(license.version)}`].filter(Boolean).join(', ');

  if (design === 'timeline') {
    const rest = facts.filter((f) => !FIRST_FACTS.includes(f.label));
    const hasMore = attachments.length > 0 || text(license.download_url) || (copyEnabled && (text(license.additional_key) || text(license.notes)));
    return (
      <section aria-label="Ausgewählte Lizenz" className="lv-sheet bg-shell-surface text-ink">
        <div className="flex flex-col gap-5 p-5 md:px-8">
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="flex min-w-0 flex-[1_1_260px] items-center gap-4">
              {text(license.icon) && <LicenseTile license={license} large />}
              <div className="min-w-0">
                <h1 className="text-balance text-2xl font-semibold leading-tight tracking-tight [overflow-wrap:anywhere] md:text-3xl">{termSentence(name, days)}</h1>
                {product && <p className="mt-1 text-gray-600">{product}</p>}
              </div>
            </div>
            {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
          </div>
          <Calendar end={expiryDay(license)} tone={tone} />
          {locked}
          {key && copyEnabled && <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">{keyBlock}{copyButton}</div>}
          {factList(facts.filter((f) => FIRST_FACTS.includes(f.label)), YEAR_COLUMNS)}
          {/* Folded, so the list below keeps its room. */}
          {(hasMore || rest.length > 0) && (
            <details>
              <summary className="inline-flex min-h-10 cursor-pointer items-center rounded font-medium text-brand underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">
                {attachments.length > 0 ? `Alle Angaben und Anhänge (${attachments.length})` : 'Alle Angaben'}
              </summary>
              <div className="flex flex-col gap-5 pt-3">
                {factList(rest, YEAR_COLUMNS)}
                {more}
              </div>
            </details>
          )}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Ausgewählte Lizenz" className="lv-sheet h-full overflow-y-auto bg-shell-hover p-4 text-ink md:p-6">
      <article className="mx-auto max-w-2xl overflow-hidden rounded-md bg-white shadow-[0_14px_30px_-14px_rgb(var(--lv-brand-dark)/.45)]">
        <header className="relative flex min-h-52 flex-col justify-end overflow-hidden bg-brand-dark p-6 text-white">
          <div aria-hidden="true" className="lv-fade absolute inset-0">
            <svg viewBox="0 0 400 400" className="absolute -right-28 -top-44 h-[400px] w-[400px]">
              <path d={art?.rosette} fill="none" stroke="#7FD1AE" strokeWidth=".8" />
            </svg>
          </div>
          {text(license.icon) && <div className="relative mb-auto pb-4"><LicenseTile license={license} large /></div>}
          <h1 className="lv-on-pattern relative text-balance text-3xl font-semibold leading-tight tracking-tight [overflow-wrap:anywhere]">{name}</h1>
          <p className="lv-on-pattern relative mt-2 text-lg font-medium">{termLabel(days)}</p>
          {product && <p className="lv-on-pattern relative text-white/85">{product}</p>}
        </header>
        <svg viewBox="0 0 600 60" preserveAspectRatio="none" aria-hidden="true" className="block h-8 w-full bg-brand-soft">
          <path d={art?.weave} fill="none" className="stroke-brand" strokeWidth=".8" vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="flex flex-col gap-5 p-6">
          {locked}
          {keyBlock}
          {copyButton}
          {actions && <div className="flex flex-wrap gap-2 [&>*]:flex-1">{actions}</div>}
          {factList(facts, 'grid-cols-2')}
          {more}
        </div>
      </article>
    </section>
  );
}
