import { useEffect, useMemo, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Search, RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { toast } from 'sonner';
import { formatServerTime } from '@/lib/utils';
import type { AuditLogEntry } from '@/types';

/** Log entries contain user input; the print window is built from an HTML string. */
function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function LogRow({ log, showUser }: { log: AuditLogEntry; showUser?: boolean }) {
  const changes = Array.isArray(log.details_json) ? log.details_json : [];
  const target = [log.entity_type, log.entity_id].filter(Boolean).join(' ');
  return (
    <li className="grid gap-x-6 gap-y-1 px-4 py-3 sm:grid-cols-[11rem_1fr] sm:px-6">
      <span className="text-sm tabular-nums text-gray-600">{formatServerTime(log.created_at)}</span>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p>
          <span className="font-medium">{log.action}</span>
          {target && <span className="text-gray-600"> {target}</span>}
          {showUser && <span className="text-gray-600"> von {log.username || 'System'}</span>}
        </p>
        {changes.map((c, index) => (
          <p key={index} className="text-sm text-gray-600">{c.field}: „{c.from}“ → „{c.to}“</p>
        ))}
        {!log.details_json && log.details && <p className="text-sm text-gray-600">{log.details}</p>}
      </div>
    </li>
  );
}

const SELECT =
  'h-10 rounded-md border border-line-strong bg-white px-3 text-ink focus-visible:border-brand focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand';

export function AuditLogSettings() {
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [actions, setActions] = useState<string[]>([]);
  const [userOnly, setUserOnly] = useState(false);
  const [groupByUser, setGroupByUser] = useState(true);
  const [timeRange, setTimeRange] = useState('');
  const [retentionDays, setRetentionDays] = useState(0);
  const [isLoading, setIsLoading] = useState(false);

  const groupedLogs = useMemo(() => {
    const groups: Record<string, AuditLogEntry[]> = {};
    logs.forEach((l) => {
      const key = l.username || 'System';
      if (!groups[key]) groups[key] = [];
      groups[key].push(l);
    });
    return groups;
  }, [logs]);

  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const loadLogs = async () => {
    try {
      setIsLoading(true);
      const data = await api.getAuditLogs(search, actionFilter, userOnly, timeRange ? Number(timeRange) : undefined);
      setLogs(data);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Audit-Log konnte nicht geladen werden');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    api.getAuditLogActions().then(setActions).catch(() => {});
    api.getAuditRetention().then(r => setRetentionDays(r.days)).catch(() => {});
    const stored = localStorage.getItem('audit_group_by_user');
    if (stored) {
      setGroupByUser(stored === 'true');
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(loadLogs, 300);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Filterwechsel soll neu laden; loadLogs ist pro Render neu definiert
  }, [search, actionFilter, userOnly, timeRange]);

  const exportCsv = async () => {
    try {
      const blob = await api.exportAuditLogs({ search, action: actionFilter || undefined, userOnly });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'audit-log.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Export fehlgeschlagen');
    }
  };

  const exportPdf = () => {
    const rows = logs.map(l => `
      <tr>
        <td>${escapeHtml(formatServerTime(l.created_at))}</td>
        <td>${escapeHtml(l.username || 'System')}</td>
        <td>${escapeHtml(l.action)}</td>
        <td>${escapeHtml(l.entity_type || '-')}</td>
        <td>${escapeHtml(l.entity_id)}</td>
        <td>${escapeHtml(l.details)}</td>
      </tr>
    `).join('');

    const html = `
      <html>
        <head>
          <title>Audit Log</title>
          <style>
            body { font-family: Arial, sans-serif; padding: 16px; }
            table { width: 100%; border-collapse: collapse; font-size: 12px; }
            th, td { border: 1px solid #ddd; padding: 6px; text-align: left; }
            th { background: #f5f5ee; }
          </style>
        </head>
        <body>
          <h2>Audit Log</h2>
          <table>
            <thead>
              <tr>
                <th>Zeit</th>
                <th>Benutzer</th>
                <th>Aktion</th>
                <th>Typ</th>
                <th>ID</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </body>
      </html>
    `;
    const win = window.open('', '_blank');
    if (!win) return;
    win.document.write(html);
    win.document.close();
    win.focus();
    win.print();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col text-ink">
      <p className="px-4 pt-1 text-sm text-gray-600 sm:px-6">Änderungen prüfen, filtern und exportieren.</p>

        <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3 sm:px-6">
          <div className="relative min-w-52 flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
            <Input
              aria-label="Audit Log durchsuchen"
              placeholder="Benutzer, Aktion oder Details suchen"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-10 w-full bg-white pl-9"
            />
          </div>
          <select
            aria-label="Aktion"
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className={SELECT}
          >
            <option value="">Alle Aktionen</option>
            {actions.map(a => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
          <div className="flex items-center gap-2">
            <Switch aria-label="Nur ich" checked={userOnly} onCheckedChange={setUserOnly} />
            <span className="text-sm text-gray-600">Nur ich</span>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              aria-label="Gruppieren"
              checked={groupByUser}
              onCheckedChange={(val) => {
                setGroupByUser(val);
                localStorage.setItem('audit_group_by_user', String(val));
              }}
            />
            <span className="text-sm text-gray-600">Gruppieren</span>
          </div>
          <Button variant="outline" onClick={loadLogs} disabled={isLoading}>
            <RefreshCw className="h-4 w-4 mr-1" />
            Aktualisieren
          </Button>
          <Button variant="outline" onClick={exportCsv}>
            CSV
          </Button>
          <Button
            variant="outline"
            onClick={async () => {
              try {
              const blob = await api.exportAuditLogsJson({
                search,
                action: actionFilter || undefined,
                userOnly,
                days: timeRange ? Number(timeRange) : undefined
              });
                const url = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'audit-log.json';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                window.URL.revokeObjectURL(url);
              } catch (error) {
                toast.error((error as { message?: string }).message || 'Export fehlgeschlagen');
              }
            }}
          >
            JSON
          </Button>
          <Button variant="outline" onClick={exportPdf}>
            PDF
          </Button>
          <Button
            variant="outline"
            onClick={async () => {
              if (!confirm('Audit Log wirklich löschen? (Vorher Export empfohlen)')) return;
              try {
                await api.resetAuditLog();
                toast.success('Audit Log zurückgesetzt');
                loadLogs();
              } catch (error) {
                toast.error((error as { message?: string }).message || 'Zurücksetzen fehlgeschlagen');
              }
            }}
            className="border-red-300 text-red-700 hover:bg-red-50 hover:text-red-700"
          >
            Log löschen
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3 sm:px-6">
          <span className="text-sm text-gray-600">Aufbewahrung (Tage):</span>
          <Input
            type="number"
            min={0}
            aria-label="Aufbewahrung in Tagen"
            value={retentionDays}
            onChange={(e) => setRetentionDays(Number(e.target.value))}
            className="h-10 w-24 bg-white"
          />
          <Button
            variant="outline"
            onClick={async () => {
              try {
                const res = await api.setAuditRetention(retentionDays);
                toast.success(`Aufbewahrung gesetzt: ${res.days} Tage`);
                loadLogs();
              } catch (error) {
                toast.error((error as { message?: string }).message || 'Speichern fehlgeschlagen');
              }
            }}
          >
            Speichern
          </Button>
          <span className="text-sm text-gray-600">0 = unbegrenzt</span>
          <div className="flex items-center gap-2">
            <span className="text-sm text-gray-600">Zeitraum:</span>
            <select
              aria-label="Zeitraum"
              value={timeRange}
              onChange={(e) => setTimeRange(e.target.value)}
              className={SELECT}
            >
              <option value="">Alle</option>
              <option value="7">Letzte 7 Tage</option>
              <option value="30">Letzte 30 Tage</option>
              <option value="90">Letzte 90 Tage</option>
            </select>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {logs.length === 0 && (
            <p className="p-8 text-center text-gray-600">{isLoading ? 'Lädt...' : 'Keine Einträge'}</p>
          )}
          {groupByUser ? (
            Object.entries(groupedLogs).map(([user, entries]) => (
              <section key={user}>
                <button
                  type="button"
                  aria-expanded={!collapsedGroups[user]}
                  onClick={() => setCollapsedGroups(prev => ({ ...prev, [user]: !prev[user] }))}
                  className="sticky top-0 z-10 flex min-h-11 w-full items-center justify-between gap-3 border-b border-line bg-shell-surface px-4 text-left sm:px-6"
                >
                  <span className="font-semibold">
                    {user} <span className="font-normal text-gray-600">({entries.length})</span>
                  </span>
                  <span className="text-sm font-medium text-brand">{collapsedGroups[user] ? 'Einblenden' : 'Ausblenden'}</span>
                </button>
                {!collapsedGroups[user] && (
                  <ul className="divide-y divide-line border-b border-line">
                    {entries.map((log) => <LogRow key={log.id} log={log} />)}
                  </ul>
                )}
              </section>
            ))
          ) : (
            <ul className="divide-y divide-line">
              {logs.map((log) => <LogRow key={log.id} log={log} showUser />)}
            </ul>
          )}
        </div>
    </div>
  );
}
