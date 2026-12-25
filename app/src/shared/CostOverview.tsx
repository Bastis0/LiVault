// Cost page of the web app and the clients: running costs first, purchases below.
import { useMemo } from 'react';
import { costOverview, perMonth, type CostEntry, type CostGroup, type CurrencyCosts } from './costs';
import { formatPrice } from './fields';

const entriesText = (n: number) => (n === 1 ? '1 Eintrag' : `${n.toLocaleString('de-DE')} Einträge`);
const HEAD = 'px-3 py-2 text-right font-medium first:pl-0 first:text-left last:pr-0';
const CELL = 'px-3 py-2 text-right tabular-nums first:pl-0 first:text-left last:pr-0';

function Groups({ title, groups, currency }: { title: string; groups: CostGroup[]; currency: string }) {
  return (
    <div className="min-w-0">
      <table className="w-full text-base">
        <caption className="pb-1 text-left font-semibold">{title}</caption>
        <thead>
          <tr className="border-b border-line-strong text-sm text-gray-600">
            <th scope="col" className={HEAD}>Name</th>
            <th scope="col" className={HEAD}>im Monat</th>
            <th scope="col" className={HEAD}>im Jahr</th>
          </tr>
        </thead>
        <tbody>
          {groups.map(({ name, yearCents }) => (
            <tr key={name} className="border-b border-line">
              <th scope="row" className={`${CELL} break-words font-normal`}>{name || <span className="text-gray-600">Ohne Angabe</span>}</th>
              <td className={`${CELL} whitespace-nowrap`}>{formatPrice(perMonth(yearCents), currency)}</td>
              <td className={`${CELL} whitespace-nowrap`}>{formatPrice(yearCents, currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Currency({ costs, titled }: { costs: CurrencyCosts; titled: boolean }) {
  const { currency, subscriptions, yearCents, byCategory, byVendor, purchases } = costs;
  return (
    <section className="border-t border-line py-6 first:border-t-0 first:pt-0" aria-label={`Kosten in ${currency}`}>
      {titled && <h2 className="mb-4 text-lg font-semibold">{currency}</h2>}
      {subscriptions > 0 && (
        <>
          <p className="text-gray-600">Laufende Kosten aus {subscriptions === 1 ? '1 Abo' : `${subscriptions} Abos`}</p>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <span className="text-3xl font-bold tabular-nums">{formatPrice(yearCents, currency)} <span className="text-base font-normal">im Jahr</span></span>
            <span className="text-lg tabular-nums">{formatPrice(perMonth(yearCents), currency)} im Monat</span>
          </p>
          <div className="mt-6 grid gap-x-10 gap-y-6 xl:grid-cols-2">
            <Groups title="Nach Kategorie" groups={byCategory} currency={currency} />
            <Groups title="Nach Hersteller" groups={byVendor} currency={currency} />
          </div>
        </>
      )}
      {purchases.length > 0 && (
        <table className={`w-full max-w-md text-base ${subscriptions > 0 ? 'mt-8' : ''}`}>
          <caption className="pb-1 text-left font-semibold">Käufe je Jahr</caption>
          <thead>
            <tr className="border-b border-line-strong text-sm text-gray-600">
              <th scope="col" className={HEAD}>Jahr</th>
              <th scope="col" className={HEAD}>Anzahl</th>
              <th scope="col" className={HEAD}>Summe</th>
            </tr>
          </thead>
          <tbody>
            {purchases.map(({ year, count, cents }) => (
              <tr key={year ?? 'none'} className="border-b border-line">
                <th scope="row" className={`${CELL} font-normal`}>{year ?? <span className="text-gray-600">Ohne Kaufdatum</span>}</th>
                <td className={CELL}>{count}</td>
                <td className={`${CELL} whitespace-nowrap`}>{formatPrice(cents, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function CostOverview({ entries }: { entries: CostEntry[] }) {
  const { currencies, missing } = useMemo(() => costOverview(entries), [entries]);
  const left = [
    missing.price > 0 && `${entriesText(missing.price)} ohne Preis`,
    missing.type > 0 && `${entriesText(missing.type)} mit Preis, aber ohne Lizenzart`,
    missing.cycle > 0 && `${entriesText(missing.cycle)} ohne Abrechnung (monatlich oder jährlich)`,
  ].filter(Boolean);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-white px-4 py-5 text-ink sm:px-6">
      <div className="max-w-5xl">
        <h1 className="text-xl font-bold">Kosten</h1>
        <div className="mt-5">
          {currencies.length === 0 && (
            <p>Noch keine Kosten. Gezählt werden Einträge mit Lizenzart und Preis; beides wird beim Bearbeiten einer Lizenz eingetragen.</p>
          )}
          {currencies.map((c) => <Currency key={c.currency} costs={c} titled={currencies.length > 1} />)}
        </div>
        {left.length > 0 && (
          <div className="mt-2 rounded-md border border-line-strong bg-shell-surface px-4 py-3">
            <p className="font-medium">Nicht mitgerechnet:</p>
            <ul className="mt-1 list-disc pl-5">{left.map((line) => <li key={String(line)}>{line}</li>)}</ul>
          </div>
        )}
        {currencies.length > 0 && (
          <p className="mt-4 text-sm text-gray-600">
            Laufende Kosten zählen nur Abos, die weder abgelaufen noch archiviert sind. Käufe zählen auch, wenn der Eintrag archiviert ist.
          </p>
        )}
      </div>
    </div>
  );
}
