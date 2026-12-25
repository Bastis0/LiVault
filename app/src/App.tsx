import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Sidebar } from '@/components/Sidebar';
import { LicenseList } from '@/components/LicenseList';
import { LicensePreview } from '@/components/LicensePreview';
import { LicenseDialog } from '@/components/LicenseDialog';
import { LoginDialog } from '@/components/LoginDialog';
import { ImportDialog } from '@/components/ImportDialog';
import { SettingsPage, type SectionId } from '@/components/settings/SettingsPage';
import { MailNoticeBar } from '@/components/MailNoticeBar';
import { ManualDialog } from '@/components/ManualDialog';
import { BulkEditDialog } from '@/components/BulkEditDialog';
import { DuplicateLicensesDialog } from '@/components/DuplicateLicensesDialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ArrowLeft, Plus, Upload, Download, Search, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { License, User } from '@/types';
import { api, type MailNotice, type OverviewEntry } from '@/lib/api';
import { useIsMobile } from '@/hooks/use-mobile';
import { storedDesign, storeDesign } from '@/lib/utils';
import { LicenseFilterBar } from '@/shared/LicenseFilterBar';
import { emptyListText, filterLicenses, NO_FILTER, type LicenseFilter } from '@/shared/fields';
import { CostOverview } from '@/shared/CostOverview';
import { ExpiryNotice } from '@/shared/ExpiryNotice';
import { isNoticeDue, noticeKeys, parseHidden, soonLicenses } from '@/shared/expiry';
import { SOON_DAYS } from '@/shared/visuals';
import { applyDesign, isDesign, type Design } from '@/shared/design';
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from '@/components/ui/resizable';

/** Per user: several people may share a browser. */
const hiddenKey = (userId: number) => `expiry_notice_hidden_${userId}`;

function App() {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [selectedLicense, setSelectedLicense] = useState<License | null>(null);
  const [licenses, setLicenses] = useState<License[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [isLicenseDialogOpen, setIsLicenseDialogOpen] = useState(false);
  const [isImportDialogOpen, setIsImportDialogOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SectionId | null>(null);
  const [backupWarning, setBackupWarning] = useState(false);
  const [mailNotice, setMailNotice] = useState<MailNotice | null>(null);
  const [mailNoticeHidden, setMailNoticeHidden] = useState(false);
  // All entries whatever is searched for or shown: counter, expiry notice and costs.
  const [overview, setOverview] = useState<OverviewEntry[]>([]);
  const [hiddenExpiry, setHiddenExpiry] = useState<string[]>([]);
  const [isDuplicateDialogOpen, setIsDuplicateDialogOpen] = useState(false);
  const [isExportDialogOpen, setIsExportDialogOpen] = useState(false);
  const [isManualOpen, setIsManualOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'csv' | 'json'>('csv');
  const [exportDelimiter, setExportDelimiter] = useState(';');
  const [editingLicense, setEditingLicense] = useState<License | null>(null);
  const [appVersion, setAppVersion] = useState<string>('');
const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [activeView, setActiveView] = useState('licenses');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [filter, setFilter] = useState<LicenseFilter>(NO_FILTER);
  const [isBulkEditOpen, setIsBulkEditOpen] = useState(false);
  const shownLicenses = useMemo(() => filterLicenses(licenses, filter), [licenses, filter]);
  const [previewWidth, setPreviewWidth] = useState(50);
  const lastSavedPreview = useRef<number | null>(null);
  const pendingPreview = useRef<number | null>(null);
  const previewSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [layoutReady, setLayoutReady] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  const [copyEnabled, setCopyEnabled] = useState(true);
  const [design, setDesign] = useState<Design>(storedDesign);
  const isMobile = useIsMobile();
  const effectiveCopyEnabled = copyEnabled || currentUser?.is_admin === 1;

  useEffect(() => {
    applyDesign(design);
    storeDesign(design);
  }, [design]);

  useEffect(() => {
    const token = api.getToken();
    if (token) {
      setIsAuthenticated(true);
      loadCurrentUser();
      api.getVersion().then(v => setAppVersion(v.version)).catch(() => setAppVersion(''));
    } else {
      setLayoutReady(true);
      setPreviewReady(true);
    }
  }, []);

  useEffect(() => {
    const handler = () => {
      setIsAuthenticated(false);
      setIsSettingsOpen(false);
      setBackupWarning(false);
      setMailNotice(null);
      setMailNoticeHidden(false);
      setOverview([]);
      setCurrentUser(null);
      setLicenses([]);
      setSelectedLicense(null);
      setSelectedIds([]);
    };
    window.addEventListener('auth:logout', handler);
    return () => window.removeEventListener('auth:logout', handler);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (typeof currentUser?.preview_width === 'number') {
      setPreviewWidth(currentUser.preview_width);
      // Laying out the page reports this width as well; that is no change to save.
      lastSavedPreview.current = currentUser.preview_width;
    }
    if (isDesign(currentUser?.design)) setDesign(currentUser.design);
    if (typeof currentUser?.copy_enabled === 'number') {
      setCopyEnabled(currentUser.copy_enabled === 1);
    }
    if (currentUser && (currentUser.preview_width === null || typeof currentUser.preview_width === 'undefined')) {
      const stored = localStorage.getItem('preview_width');
      if (stored) {
        const val = Number(stored);
        if (!Number.isNaN(val) && val >= 20 && val <= 80) {
          setPreviewWidth(val);
          api.updateUserSettings(val).catch(() => {});
        }
      }
    }
    if (currentUser) {
      setLayoutReady(true);
      setPreviewReady(true);
    }
  }, [currentUser]);

  useEffect(() => {
    if (isAuthenticated) {
      loadLicenses();
      setSelectedIds([]); // Reset selection on view change or search
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Laedt absichtlich nur bei Oeffnen bzw. Wechsel der Steuerkriterien, nicht bei jedem Render
  }, [isAuthenticated, debouncedSearch, activeView]);

  useEffect(() => {
    let keyHandler: ((e: KeyboardEvent) => void) | null = null;
    const handler = (e: Event) => {
      const target = e.target as HTMLElement | null;
      const allow = target?.closest?.('.copy-allowed');
      if (allow) return;
      e.preventDefault();
    };

    if (!effectiveCopyEnabled) {
      document.body.classList.add('copy-locked');
      document.addEventListener('copy', handler);
      document.addEventListener('cut', handler);
      document.addEventListener('contextmenu', handler);
      document.addEventListener('dragstart', handler);
      keyHandler = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'x')) {
          handler(e);
        }
      };
      document.addEventListener('keydown', keyHandler);
    } else {
      document.body.classList.remove('copy-locked');
    }

    return () => {
      document.body.classList.remove('copy-locked');
      document.removeEventListener('copy', handler);
      document.removeEventListener('cut', handler);
      document.removeEventListener('contextmenu', handler);
      document.removeEventListener('dragstart', handler);
      if (keyHandler) document.removeEventListener('keydown', keyHandler);
    };
  }, [effectiveCopyEnabled]);

  useEffect(() => {
    return () => {
      if (previewSaveTimer.current) {
        clearTimeout(previewSaveTimer.current);
      }
    };
  }, []);

  // Shown in the menu, so a failing copy is noticed without opening the settings.
  const isAdmin = currentUser?.is_admin === 1;
  const checkBackup = useCallback(() => {
    if (!isAdmin) return setBackupWarning(false);
    api.getOffsiteState()
      .then(s => setBackupWarning([s.smb, s.webdav].some(t => t.enabled && t.error)))
      .catch(() => {});
  }, [isAdmin]);
  const checkWarnings = useCallback(() => {
    checkBackup();
    api.getMailNotice().then(setMailNotice).catch(() => {});
  }, [checkBackup]);
  const loadOverview = useCallback(() => {
    api.getOverview().then(setOverview).catch(() => {});
  }, []);
  // The page often stays open for days, so both are asked for again when it comes to the front.
  const userId = currentUser?.id;
  useEffect(() => {
    if (!userId) return;
    setHiddenExpiry(parseHidden(localStorage.getItem(hiddenKey(userId))));
    checkWarnings();
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      checkWarnings();
      loadOverview();
    };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [userId, checkWarnings, loadOverview]);

  const soonCount = useMemo(() => soonLicenses(overview).length, [overview]);
  const expiryKeys = useMemo(() => noticeKeys(overview.map(license => ({ key: String(license.id), license }))), [overview]);
  const hideExpiryNotice = () => {
    setHiddenExpiry(expiryKeys);
    if (userId) localStorage.setItem(hiddenKey(userId), JSON.stringify(expiryKeys));
  };

  const schedulePreviewSave = (next: number) => {
    if (!currentUser) return;
    if (previewSaveTimer.current) {
      clearTimeout(previewSaveTimer.current);
    }
    previewSaveTimer.current = setTimeout(async () => {
      if (lastSavedPreview.current === next) return;
      try {
        setPreviewWidth(next);
        localStorage.setItem('preview_width', String(next));
        await api.updateUserSettings(next);
        lastSavedPreview.current = next;
        toast.success('Vorschau-Breite gespeichert');
        loadCurrentUser();
      } catch {
        // ignore save errors
      }
    }, 250);
  };

  const handleDesignChange = async (next: Design) => {
    const previous = design;
    setDesign(next);
    try {
      await api.updateUserSettings(undefined, undefined, next);
      setCurrentUser((user) => user && { ...user, design: next });
    } catch (error) {
      setDesign(previous);
      toast.error((error as { message?: string }).message || 'Design konnte nicht gespeichert werden');
    }
  };

  const loadCurrentUser = async () => {
    try {
      const user = await api.getCurrentUser();
      setCurrentUser(user);
    } catch (error) {
      console.error('Failed to load current user:', error);
      setLayoutReady(true);
      setPreviewReady(true);
    }
  };

  // Views are switched faster than lists load: only the latest answer counts.
  const listRequest = useRef(0);

  const loadLicenses = async () => {
    const request = ++listRequest.current;
    loadOverview();
    if (activeView === 'costs') return;
    try {
      const data = await api.getLicenses(debouncedSearch || undefined, undefined, undefined, activeView);
      if (request !== listRequest.current) return;
      setLicenses(activeView === 'soon' ? soonLicenses(data) : data);
    } catch {
      toast.error('Fehler beim Laden der Lizenzen');
    }
  };

  const handleToggleSelect = (id: number) => {
    setSelectedIds(prev => 
      prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
    );
  };

  const handleToggleSelectAll = () => {
    setSelectedIds(prev => 
      prev.length === shownLicenses.length ? [] : shownLicenses.map(l => l.id)
    );
  };

  // Marked entries must stay visible: a bulk action would hit hidden ones as well.
  const handleFilterChange = (next: LicenseFilter) => {
    setFilter(next);
    setSelectedIds([]);
  };

  const handleBulkEdited = async () => {
    setIsBulkEditOpen(false);
    setSelectedIds([]);
    loadLicenses();
    if (selectedLicense && selectedIds.includes(selectedLicense.id)) handleLicenseSelect(selectedLicense);
  };

  const handleBulkDelete = async () => {
    if (selectedIds.length === 0) return;
    
    const confirmMsg = activeView === 'trash' 
      ? `${selectedIds.length} Lizenzen endgültig löschen?` 
      : `${selectedIds.length} Lizenzen in den Papierkorb verschieben?`;

    if (!confirm(confirmMsg)) return;

    try {
      await api.deleteLicensesBulk(selectedIds);
      toast.success(`${selectedIds.length} Lizenzen verarbeitet`);
      
      // Wenn die aktuell ausgewählte Lizenz unter den gelöschten war, Vorschau leeren
      if (selectedLicense && selectedIds.includes(selectedLicense.id)) {
        setSelectedLicense(null);
      }
      
      setSelectedIds([]);
      loadLicenses(); // Liste neu laden
    } catch (error) {
      toast.error('Fehler beim Massenlöschen: ' + (error as { message?: string }).message);
    }
  };

  const handleBulkArchive = async (archived: boolean) => {
    if (selectedIds.length === 0) return;

    const confirmMsg = archived
      ? `${selectedIds.length} Lizenzen archivieren?`
      : `${selectedIds.length} Lizenzen aus dem Archiv holen?`;

    if (!confirm(confirmMsg)) return;

    try {
      await api.archiveLicenses(selectedIds, archived);
      toast.success(archived ? 'Lizenzen archiviert' : 'Lizenzen dearchiviert');
      setSelectedIds([]);
      loadLicenses();
      if (selectedLicense && selectedIds.includes(selectedLicense.id)) {
        setSelectedLicense(null);
      }
    } catch {
      toast.error('Fehler beim Archivieren');
    }
  };

  const handleLogin = () => {
    setIsAuthenticated(true);
    loadCurrentUser();
    loadLicenses();
    api.getVersion().then(v => setAppVersion(v.version)).catch(() => setAppVersion(''));

  };

  const handleLogout = () => {
    api.clearToken();
    setIsAuthenticated(false);
    setIsSettingsOpen(false);
    setBackupWarning(false);
    setMailNotice(null);
    setMailNoticeHidden(false);
    setOverview([]);
    setCurrentUser(null);
    setLicenses([]);
    setSelectedLicense(null);
    setSelectedIds([]);
  };

  // The list endpoint returns plain license rows without their attachments.
  // Selecting or opening an entry therefore loads the full record, falling
  // back to the list row if that request fails.
  const loadFullLicense = async (license: License): Promise<License> => {
    try {
      return await api.getLicense(license.id);
    } catch {
      return license;
    }
  };

  // Counts selections so a slow response for an earlier click cannot overwrite
  // the entry the user selected last.
  const selectRequest = useRef(0);

  const handleLicenseSelect = async (license: License) => {
    const requestId = ++selectRequest.current;
    setSelectedLicense(license);
    const full = await loadFullLicense(license);
    if (requestId === selectRequest.current) {
      setSelectedLicense(full);
    }
  };

  const handleLicenseDoubleClick = async (license: License) => {
    const full = await loadFullLicense(license);
    setEditingLicense(full);
    setIsLicenseDialogOpen(true);
  };

  const handleAddLicense = () => {
    setEditingLicense(null);
    setIsLicenseDialogOpen(true);
  };

  // Refreshes the list and the open dialogs when the ACL of a license changes
  // from inside LicenseDialog (visibility toggle, share management).
  const handleLicenseChanged = async (license: License) => {
    loadLicenses();
    setEditingLicense(license);
    if (selectedLicense?.id === license.id) {
      setSelectedLicense(license);
    }
  };

  const handleSaveLicense = async (license: Partial<License>) => {
    try {
      if (editingLicense) {
        await api.updateLicense(editingLicense.id, license);
        toast.success('Lizenz aktualisiert');
      } else {
        await api.createLicense(license);
        toast.success('Lizenz erstellt');
      }
      setIsLicenseDialogOpen(false);
      loadLicenses();
      if (selectedLicense && editingLicense?.id === selectedLicense.id) {
        const updated = await api.getLicense(selectedLicense.id);
        setSelectedLicense(updated);
      }
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Fehler beim Speichern');
    }
  };

  const handleRestoreLicense = async (id: number) => {
    try {
      await api.restoreLicense(id);
      toast.success('Lizenz wiederhergestellt');
      loadLicenses();
      if (selectedLicense?.id === id) {
        const updated = await api.getLicense(id);
        setSelectedLicense(updated);
      }
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Fehler beim Wiederherstellen');
    }
  };

  const handleArchiveLicense = async (id: number, archived: boolean) => {
    try {
      if (archived) {
        await api.archiveLicense(id);
        toast.success('Lizenz archiviert');
      } else {
        await api.unarchiveLicense(id);
        toast.success('Lizenz dearchiviert');
      }
      loadLicenses();
      if (selectedLicense?.id === id) {
        if (!archived) {
          const updated = await api.getLicense(id);
          setSelectedLicense(updated);
        } else {
          setSelectedLicense(null);
        }
      }
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Fehler beim Archivieren');
    }
  };

  const handleDeleteLicense = async (id: number) => {
    try {
      await api.deleteLicense(id);
      if (activeView === 'trash') {
        toast.success('Lizenz endgültig gelöscht');
      } else {
        toast.success('Lizenz in den Papierkorb verschoben');
      }
      loadLicenses();
      if (selectedLicense?.id === id) {
        setSelectedLicense(null);
      }
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Fehler beim Löschen');
    }
  };

  const handleExport = async (format: 'csv' | 'json', delimiter: string) => {
    try {
      const blob = await api.exportLicenses({
        format,
        delimiter: format === 'csv' ? delimiter : undefined
      });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const ext = format === 'json' ? 'json' : 'csv';
      a.download = `licenses-export-${new Date().toISOString().split('T')[0]}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      toast.success('Export erfolgreich');
    } catch {
      toast.error('Export fehlgeschlagen');
    }
  };

  if (!isAuthenticated) {
    return <LoginDialog onLogin={handleLogin} />;
  }

  // An entry from the previous view would keep the wrong actions (trash) and, on phones, cover the list.
  const handleViewChange = (view: string) => {
    if (view !== activeView || isMobile) {
      selectRequest.current++;
      setSelectedLicense(null);
      setSelectedIds([]);
    }
    if (view !== activeView) setFilter(NO_FILTER);
    setActiveView(view);
    setIsSettingsOpen(false);
  };

  const openSettings = (section: SectionId | null) => {
    setSettingsSection(section);
    setIsSettingsOpen(true);
  };
  const warnings: SectionId[] = [...(isAdmin && mailNotice ? ['mail' as const] : []), ...(backupWarning ? ['backup' as const] : [])];
  const notices = (
    <>
      {mailNotice && !mailNoticeHidden && (
        <MailNoticeBar notice={mailNotice} onOpenSettings={isAdmin ? () => openSettings('mail') : undefined} onHide={() => setMailNoticeHidden(true)} />
      )}
      {activeView === 'licenses' && isNoticeDue(expiryKeys, hiddenExpiry) && (
        <ExpiryNotice count={expiryKeys.length} onShow={() => handleViewChange('soon')} onHide={hideExpiryNotice} />
      )}
    </>
  );

  const toolbar = (
    <>
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-white px-4 py-3">
      <div className="relative min-w-52 flex-1">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
        <Input
          aria-label="Durchsuchen"
          placeholder={`${
            activeView === 'trash' 
              ? 'Papierkorb' 
              : activeView === 'expired' 
                ? 'Abgelaufene' 
                : activeView === 'soon'
                ? 'Bald ablaufende'
                : activeView === 'archive'
                  ? 'Archiv'
                  : 'Lizenzen'
          } durchsuchen...`}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="h-10 w-full bg-white pl-9"
        />
      </div>

      {selectedIds.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-gray-500 mr-2">
            {selectedIds.length} ausgewählt
          </span>
          {activeView !== 'trash' && (
            <Button variant="outline" onClick={() => setIsBulkEditOpen(true)} className="border-line-strong">
              Bearbeiten
            </Button>
          )}
          {activeView !== 'trash' && (
            <Button
              variant="outline"
              onClick={() => handleBulkArchive(activeView !== 'archive')}
              className="border-line-strong"
            >
              {activeView === 'archive' ? 'Dearchivieren' : 'Archivieren'}
            </Button>
          )}
          <Button
            variant="outline"
            onClick={handleBulkDelete}
            className="border-red-200 text-red-600 hover:bg-red-50"
          >
            <Trash2 className="h-4 w-4 mr-1" />
            Löschen
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          {activeView === 'licenses' && (
            <Button
              onClick={handleAddLicense}
              className="bg-brand hover:bg-brand-dark text-white"
            >
              <Plus className="h-4 w-4 mr-1" />
              Neue Lizenz
            </Button>
          )}
          <Button
            variant="outline"
            onClick={() => setIsImportDialogOpen(true)}
            className="border-line-strong"
          >
            <Upload className="h-4 w-4 mr-1" />
            Import
          </Button>
          <Button
            variant="outline"
            onClick={() => setIsExportDialogOpen(true)}
            className="border-line-strong"
          >
            <Download className="h-4 w-4 mr-1" />
            Export
          </Button>
        </div>
      )}
    </div>
    <LicenseFilterBar entries={licenses} filter={filter} onChange={handleFilterChange} />
    </>
  );

  const list = (
    <LicenseList
      key={activeView}
      licenses={shownLicenses}
      emptyText={activeView === 'soon' && !searchQuery && filter === NO_FILTER ? `In den nächsten ${SOON_DAYS} Tagen läuft nichts ab.` : emptyListText(filter)}
      selectedId={selectedLicense?.id}
      onSelect={handleLicenseSelect}
      onDoubleClick={handleLicenseDoubleClick}
      selectedIds={selectedIds}
      onToggleSelect={handleToggleSelect}
      onToggleSelectAll={handleToggleSelectAll}
    />
  );

  const preview = (
    <LicensePreview
      design={design}
      license={selectedLicense}
      onEdit={() => selectedLicense && handleLicenseDoubleClick(selectedLicense)}
      onDelete={handleDeleteLicense}
      onRestore={handleRestoreLicense}
      onArchive={handleArchiveLicense}
      isTrashView={activeView === 'trash'}
      isArchiveView={activeView === 'archive'}
      copyEnabled={effectiveCopyEnabled}
    />
  );

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-shell-bg text-ink md:flex-row">
      {/* Sidebar */}
      <Sidebar
        appVersion={appVersion}
        isAdmin={isAdmin}
        onLogout={handleLogout}
        onSettings={() => openSettings(null)}
        settingsWarning={[backupWarning && 'Fehler bei der NAS-Sicherung', warnings.includes('mail') && 'Erinnerungsmails kommen nicht an'].filter(Boolean).join(', ')}
        soonCount={soonCount}
        onOpenManual={() => setIsManualOpen(true)}
        onDuplicateCheck={() => setIsDuplicateDialogOpen(true)}
        activeView={isSettingsOpen ? 'settings' : activeView}
        onViewChange={handleViewChange}
      />

      {/* Main Content */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {!(layoutReady && previewReady) ? (
          <div className="flex h-full items-center justify-center text-gray-600">Lädt...</div>
        ) : isSettingsOpen ? (
          <SettingsPage
            currentUser={currentUser}
            onProfileUpdated={loadCurrentUser}
            design={design}
            onDesignChange={handleDesignChange}
            initialSection={settingsSection}
            warnings={warnings}
            onCheckWarnings={checkWarnings}
            onRestored={() => {
              setSelectedLicense(null);
              loadLicenses();
              loadCurrentUser();
            }}
          />
        ) : activeView === 'costs' ? (
          <>
            {notices}
            <CostOverview entries={overview} />
          </>
        ) : isMobile ? (
          selectedLicense ? (
            <>
              <button
                type="button"
                onClick={() => {
                  selectRequest.current++;
                  setSelectedLicense(null);
                }}
                className="flex min-h-12 shrink-0 items-center gap-2 border-b border-line bg-white px-4 font-medium text-brand"
              >
                <ArrowLeft className="h-4 w-4" />
                Zurück zur Liste
              </button>
              <div className="min-h-0 flex-1 overflow-y-auto">{preview}</div>
            </>
          ) : (
            <>
              {notices}
              {toolbar}
              <div className="min-h-0 flex-1">{list}</div>
            </>
          )
        ) : design === 'timeline' ? (
          <>
            {notices}
            {/* Fixed height: the list must not move while the user double-clicks a row. */}
            <div className="h-[min(58%,34rem)] shrink-0 overflow-y-auto border-b border-line bg-shell-surface">{preview}</div>
            {toolbar}
            <div className="min-h-0 flex-1">{list}</div>
          </>
        ) : (
          <>
            {notices}
            {toolbar}
            <div className="min-h-0 flex-1 overflow-hidden">
              <ResizablePanelGroup
                orientation="horizontal"
                defaultLayout={{ list: 100 - previewWidth, preview: previewWidth }}
                onLayoutChange={(layout) => {
                  if (!currentUser) return;
                  const raw = Array.isArray(layout)
                    ? layout[1]
                    : (layout as Record<string, number>)['preview'];
                  const rawValue = typeof raw === 'number' ? raw : previewWidth;
                  const newPreview = Math.min(80, Math.max(20, Math.round(rawValue)));
                  pendingPreview.current = newPreview;
                  schedulePreviewSave(newPreview);
                }}
              >
                <ResizablePanel id="list" defaultSize={100 - previewWidth} minSize={20} className="min-h-0">
                  {list}
                </ResizablePanel>
                <ResizableHandle withHandle />
                <ResizablePanel id="preview" defaultSize={previewWidth} minSize={20} className="min-h-0">
                  {preview}
                </ResizablePanel>
              </ResizablePanelGroup>
            </div>
          </>
        )}
      </main>

      {/* Dialogs */}
      <LicenseDialog
        open={isLicenseDialogOpen}
        onOpenChange={setIsLicenseDialogOpen}
        license={editingLicense}
        onSave={handleSaveLicense}
        copyEnabled={effectiveCopyEnabled}
        currentUser={currentUser}
        onLicenseChanged={handleLicenseChanged}
      />

      <BulkEditDialog
        open={isBulkEditOpen}
        ids={selectedIds}
        onClose={() => setIsBulkEditOpen(false)}
        onDone={handleBulkEdited}
      />

      <ImportDialog
        open={isImportDialogOpen}
        onOpenChange={setIsImportDialogOpen}
        onImportComplete={loadLicenses}
      />

      <ManualDialog open={isManualOpen} onOpenChange={(o) => setIsManualOpen(o)} isAdmin={isAdmin} />

      <DuplicateLicensesDialog
        open={isDuplicateDialogOpen}
        onOpenChange={setIsDuplicateDialogOpen}
      />
      <Dialog open={isExportDialogOpen} onOpenChange={setIsExportDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Export</DialogTitle>
            <DialogDescription>
              Wähle das Format und ggf. das Trennzeichen für den Export.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium text-gray-700">Format</label>
              <Select value={exportFormat} onValueChange={(val) => setExportFormat(val as 'csv' | 'json')}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Format auswählen" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="csv">CSV</SelectItem>
                  <SelectItem value="json">JSON</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {exportFormat === 'csv' && (
              <div className="space-y-2">
                <label className="text-sm font-medium text-gray-700">Trennzeichen</label>
                <Select value={exportDelimiter} onValueChange={setExportDelimiter}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Trennzeichen auswählen" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value=";">Semikolon (;)</SelectItem>
                    <SelectItem value=",">Komma (,)</SelectItem>
                    <SelectItem value="|">Pipe (|)</SelectItem>
                    <SelectItem value="tab">Tabulator</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setIsExportDialogOpen(false)}>
              Abbrechen
            </Button>
            <Button
              onClick={() => {
                const delimiter = exportDelimiter === 'tab' ? '\t' : exportDelimiter;
                handleExport(exportFormat, delimiter);
                setIsExportDialogOpen(false);
              }}
              className="bg-brand hover:bg-brand-dark text-white"
            >
              Exportieren
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default App;
