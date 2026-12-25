import { useState, useEffect, useRef } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import type { License, User, Attachment } from '@/types';
import { api } from '@/lib/api';
import { copyText } from '@/lib/utils';
import { BILLING_CYCLES, CURRENCIES, DEFAULT_CURRENCY, LICENSE_TYPES, parsePrice, priceText } from '@/shared/fields';
import { normalizeTotp } from '@/shared/totp';
import {
  FileText,
  Upload,
  X,
  Eye,
  EyeOff,
  Lock,
  Loader2,
  Share2,
  Users,
  Copy
} from 'lucide-react';
import { ShareSettingsDialog } from './ShareSettingsDialog';

interface LicenseDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  license: License | null;
  onSave: (license: Partial<License>) => void;
  onLicenseChanged?: (license: License) => void;
  currentUser?: User | null;
  copyEnabled?: boolean;
}

/** An empty field counts the same whether it was never set or cleared again. */
const sameForm = (a: Partial<License>, b: Partial<License>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) =>
    JSON.stringify(a[key as keyof License] ?? '') === JSON.stringify(b[key as keyof License] ?? ''));

export function LicenseDialog({
  open,
  onOpenChange,
  license,
  onSave,
  onLicenseChanged,
  currentUser,
  copyEnabled = true
}: LicenseDialogProps) {
  const [formData, setFormData] = useState<Partial<License>>({
    status: 'active',
    two_fa_enabled: 0,
    is_archived: 0,
    installations_count: 1
  });
  // The form as loaded, to notice unsaved changes.
  const savedForm = useRef<Partial<License>>({});
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [showPassword, setShowPassword] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  // As typed; becomes price_cents once it can be read as a price.
  const [price, setPrice] = useState('');
  const [tab, setTab] = useState('general');
  const [vendors, setVendors] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [dialogSize, setDialogSize] = useState({ width: 900, height: 720 });
  const isResizing = useRef(false);
  const resizeStart = useRef({ x: 0, y: 0 });
  const resizeStartSize = useRef({ width: 0, height: 0 });

  const getTodayDate = () => new Date().toISOString().split('T')[0];

  // Reset the form only when the dialog opens or a different entry is shown,
  // not on every new license object identity (e.g. after a visibility toggle),
  // so unsaved edits survive.
  const lastLoadedKey = useRef<string | null>(null);

  useEffect(() => {
    const key = open ? String(license?.id ?? 'new') : null;
    if (key === lastLoadedKey.current) return;
    lastLoadedKey.current = key;
    if (!open) return;
    if (license) {
      savedForm.current = { ...license };
      setAttachments(license.attachments || []);
    } else {
      savedForm.current = {
        status: 'active',
        two_fa_enabled: 0,
        is_archived: 0,
        installations_count: 1,
        purchase_date: getTodayDate()
      };
      setAttachments([]);
    }
    setFormData(savedForm.current);
    setPrice(priceText(savedForm.current.price_cents));
    setTab('general');
    setShowPassword(false);
    setShowSecret(false);
    loadSuggestions();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Laedt absichtlich nur bei Oeffnen bzw. Wechsel der Steuerkriterien, nicht bei jedem Render
  }, [license?.id, open]);

  const startResizing = (e: React.MouseEvent) => {
    isResizing.current = true;
    resizeStart.current = { x: e.clientX, y: e.clientY };
    resizeStartSize.current = { width: dialogSize.width, height: dialogSize.height };
    document.addEventListener('mousemove', onResize);
    document.addEventListener('mouseup', stopResizing);
    document.body.style.cursor = 'nwse-resize';
  };

  const onResize = (e: MouseEvent) => {
    if (!isResizing.current) return;
    setDialogSize({
      width: Math.max(700, resizeStartSize.current.width + (e.clientX - resizeStart.current.x)),
      height: Math.max(520, resizeStartSize.current.height + (e.clientY - resizeStart.current.y))
    });
  };

  const stopResizing = () => {
    isResizing.current = false;
    document.removeEventListener('mousemove', onResize);
    document.removeEventListener('mouseup', stopResizing);
    document.body.style.cursor = '';
  };

  const loadSuggestions = async () => {
    try {
      const [cats, names] = await Promise.all([api.getCategories(), api.getVendors()]);
      setCategories(cats);
      setVendors(names);
    } catch (error) {
      console.error('Failed to load suggestions:', error);
    }
  };

  const handleChange = <K extends keyof License>(field: K, value: Partial<License>[K]) => {
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const data = { ...formData };
    const cents = parsePrice(price);
    if (price.trim() && cents === null) {
      setTab('general');
      toast.error('Der Preis ist nicht lesbar. Beispiel: 59,99');
      return;
    }
    data.price_cents = cents;
    if ((data.two_fa_secret ?? '') !== (savedForm.current.two_fa_secret ?? '')) {
      try {
        data.two_fa_secret = normalizeTotp(data.two_fa_secret ?? '');
      } catch (error) {
        setTab('account');
        toast.error((error as Error).message);
        return;
      }
      data.two_fa_enabled = data.two_fa_secret ? 1 : 0;
    }
    onSave(data);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !license?.id) return;

    try {
      await api.uploadAttachment(license.id, file);
      toast.success('Datei hochgeladen');
      // Reload license to get updated attachments
      const updated = await api.getLicense(license.id);
      setAttachments(updated.attachments || []);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Upload fehlgeschlagen');
    }
  };

  const handleIconUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast.error('Bitte eine Bilddatei auswählen');
      return;
    }
    if (file.size > 512 * 1024) {
      toast.error('Bild ist zu groß (max. 512 KB)');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      handleChange('icon', (reader.result as string) || '');
    };
    reader.onerror = () => {
      toast.error('Bild konnte nicht gelesen werden');
    };
    reader.readAsDataURL(file);
  };

  const handleDeleteAttachment = async (id: number) => {
    try {
      await api.deleteAttachment(id);
      setAttachments(prev => prev.filter(a => a.id !== id));
      toast.success('Anhang gelöscht');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Löschen fehlgeschlagen');
    }
  };

  // Downloads the attachment through the authenticated endpoint. The file name
  // is taken from the attachment's original name (blob fetches lose the
  // server's Content-Disposition header).
  const handleDownloadAttachment = async (att: Attachment) => {
    try {
      await api.downloadAttachment(att.id, att.original_name || 'anhang');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Download fehlgeschlagen');
    }
  };

  // Toggles the visibility; only the ACL fields are adopted into the form so
  // unsaved edits the user still has open do not get clobbered.
  const handleVisibilityChange = async (checked: boolean) => {
    if (!license) return;
    setIsVisibilitySaving(true);
    try {
      await api.setVisibility(license.id, checked ? 'group' : 'private');
      const updated = await api.getLicense(license.id);
      const saved = { visibility: updated.visibility, owner_user_id: updated.owner_user_id };
      savedForm.current = { ...savedForm.current, ...saved };
      setFormData(prev => ({ ...prev, ...saved }));
      onLicenseChanged?.(updated);
      toast.success(checked ? 'Eintrag wird mit der Gruppe geteilt' : 'Eintrag ist wieder privat');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Sichtbarkeit konnte nicht geändert werden');
    } finally {
      setIsVisibilitySaving(false);
    }
  };

  // For "Abbrechen", Escape and a click next to the dialog.
  const requestClose = () => {
    if ((sameForm(formData, savedForm.current) && price === priceText(savedForm.current.price_cents)) || confirm('Ungespeicherte Änderungen verwerfen?')) onOpenChange(false);
  };

  const isEditing = !!license;

  // Single source for badge and switch; legacy entries with an empty
  // visibility count as shared (group).
  const isPrivate = (formData.visibility ?? license?.visibility) === 'private';

  // Access management (visibility + shares) is only shown to the owner or an
  // admin; other users never see the "Zugriff" footer section at all.
  const canManageAccess = !!license && !!currentUser && (
    currentUser.is_admin === 1 || license.owner_user_id === currentUser.id
  );
  const [isShareDialogOpen, setIsShareDialogOpen] = useState(false);
  const [isVisibilitySaving, setIsVisibilitySaving] = useState(false);
  const [ownerName, setOwnerName] = useState<string | null>(null);

  useEffect(() => {
    // Owner label comes from /api/directory, the only source for full/username
    // of arbitrary users. On failure fall back to a generic id label.
    if (!open || !license || !canManageAccess || license.owner_user_id == null) {
      setOwnerName(null);
      return;
    }
    let cancelled = false;
    api.getDirectory()
      .then((dir) => {
        if (cancelled) return;
        const owner = dir.users.find(u => u.id === license.owner_user_id);
        setOwnerName(owner ? (owner.full_name || owner.username) : null);
      })
      .catch(() => {
        if (!cancelled) setOwnerName(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, license, canManageAccess]);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
      <DialogContent
        showCloseButton={false}
        // Focus the dialog itself; the first button is "Abbrechen" and Enter would discard.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement).focus();
        }}
        className="relative p-0 overflow-hidden flex flex-col shadow-2xl border border-gray-300 bg-white"
        style={{ width: `${dialogSize.width}px`, height: `${dialogSize.height}px`, maxWidth: '95vw', maxHeight: '95vh' }}
      >
        <DialogHeader className="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-2 border-b border-line px-4 py-3 text-left sm:px-6">
          <DialogTitle className="text-lg sm:text-xl">
            {isEditing ? <><span className="hidden sm:inline">Lizenz </span><span className="capitalize sm:normal-case">bearbeiten</span></> : 'Neue Lizenz'}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Dialog zum Erstellen oder Bearbeiten einer Lizenz.
          </DialogDescription>
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="h-10 border-line-strong px-3 sm:px-4" onClick={requestClose}>
              Abbrechen
            </Button>
            <Button type="submit" form="license-form" className="h-10 bg-brand px-3 text-white hover:bg-brand-dark sm:px-4">
              Speichern
            </Button>
          </div>
        </DialogHeader>

        <form id="license-form" onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <Tabs value={tab} onValueChange={setTab} className="w-full flex flex-col flex-1 min-h-0">
            <TabsList className="mx-4 mt-4 bg-shell-surface sm:mx-6">
              <TabsTrigger value="general" className="px-1 text-[13px] data-[state=active]:bg-white sm:px-3 sm:text-sm">
                Allgemein
              </TabsTrigger>
              <TabsTrigger value="keys" className="px-1 text-[13px] data-[state=active]:bg-white sm:px-3 sm:text-sm">
                Schlüssel
              </TabsTrigger>
              <TabsTrigger value="account" className="px-1 text-[13px] data-[state=active]:bg-white sm:px-3 sm:text-sm">
                Zugangsdaten
              </TabsTrigger>
              <TabsTrigger value="attachments" className="px-1 text-[13px] data-[state=active]:bg-white sm:px-3 sm:text-sm">
                Anhänge
                {attachments.length > 0 && (
                  <Badge variant="secondary" className="ml-2 text-xs">
                    {attachments.length}
                  </Badge>
                )}
              </TabsTrigger>
            </TabsList>

            <ScrollArea className="flex-1 min-h-0">
              <TabsContent value="general" className="px-4 py-4 space-y-4 mt-0 min-h-0 sm:px-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="description">Name *</Label>
                    <Input
                      id="description"
                      value={formData.description || ''}
                      onChange={(e) => handleChange('description', e.target.value)}
                      placeholder="z.B. Microsoft Office 365"
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="vendor">Hersteller</Label>
                    <Input
                      id="vendor"
                      list="vendors"
                      value={formData.vendor || ''}
                      onChange={(e) => handleChange('vendor', e.target.value)}
                      placeholder="z.B. Microsoft"
                    />
                    <datalist id="vendors">
                      {vendors.map(name => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="category">Kategorie</Label>
                    <Input
                      id="category"
                      list="categories"
                      value={formData.category || ''}
                      onChange={(e) => handleChange('category', e.target.value)}
                      placeholder="Kategorie auswählen oder eingeben"
                    />
                    <datalist id="categories">
                      {categories.map(cat => (
                        <option key={cat} value={cat} />
                      ))}
                    </datalist>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="license_type">Lizenzart</Label>
                    <select
                      id="license_type"
                      value={formData.license_type || ''}
                      onChange={(e) => handleChange('license_type', e.target.value)}
                      className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm"
                    >
                      <option value="">Ohne Angabe</option>
                      {LICENSE_TYPES.map(t => <option key={t.id} value={t.id}>{t.label} ({t.hint})</option>)}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="purchase_date">Kaufdatum</Label>
                    <Input
                      id="purchase_date"
                      type="date"
                      value={formData.purchase_date || ''}
                      onChange={(e) => handleChange('purchase_date', e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="expiry_date">Gültig bis</Label>
                    <Input
                      id="expiry_date"
                      type="date"
                      value={formData.expiry_date || ''}
                      onChange={(e) => handleChange('expiry_date', e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="price">Preis</Label>
                    <div className="flex gap-2">
                      <Input
                        id="price"
                        inputMode="decimal"
                        value={price}
                        onChange={(e) => setPrice(e.target.value)}
                        placeholder="z.B. 59,99"
                      />
                      <select
                        aria-label="Währung"
                        value={formData.currency || DEFAULT_CURRENCY}
                        onChange={(e) => handleChange('currency', e.target.value)}
                        className="h-9 shrink-0 rounded-md border border-input bg-background px-2 text-sm"
                      >
                        {[...new Set([...CURRENCIES, formData.currency || DEFAULT_CURRENCY])].map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                      {formData.license_type === 'subscription' && (
                        <select
                          aria-label="Zahlweise"
                          value={formData.billing_cycle || ''}
                          onChange={(e) => handleChange('billing_cycle', e.target.value)}
                          className="h-9 shrink-0 rounded-md border border-input bg-background px-2 text-sm"
                        >
                          <option value="">Zahlweise</option>
                          {BILLING_CYCLES.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
                        </select>
                      )}
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="status">Status</Label>
                    <select
                      id="status"
                      value={formData.status || 'active'}
                      onChange={(e) => handleChange('status', e.target.value)}
                      className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm"
                    >
                      <option value="active">Aktiv</option>
                      <option value="pending">Ausstehend</option>
                      {/* No longer offered: it follows from "Gültig bis". Older entries may still have it. */}
                      {formData.status === 'expired' && <option value="expired">Abgelaufen</option>}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="installations_count">Erlaubte Installationen</Label>
                    <Input
                      id="installations_count"
                      type="number"
                      min={1}
                      value={formData.installations_count ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        handleChange('installations_count', val === '' ? undefined : Number(val));
                      }}
                      placeholder="z.B. 3"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="installed_on">Installiert auf</Label>
                    <Textarea
                      id="installed_on"
                      value={formData.installed_on || ''}
                      onChange={(e) => handleChange('installed_on', e.target.value)}
                      placeholder="Ein Gerät je Zeile"
                      rows={2}
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="notes">Anmerkungen</Label>
                  <Textarea
                    id="notes"
                    value={formData.notes || ''}
                    onChange={(e) => handleChange('notes', e.target.value)}
                    placeholder="Zusätzliche Notizen..."
                    rows={4}
                  />
                </div>

                <h3 className="border-t border-line pt-4 text-sm font-semibold">Weitere Angaben</h3>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="product">Produkt</Label>
                    <Input
                      id="product"
                      value={formData.product || ''}
                      onChange={(e) => handleChange('product', e.target.value)}
                      placeholder="Falls es vom Namen abweicht"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="version">Version</Label>
                    <Input
                      id="version"
                      value={formData.version || ''}
                      onChange={(e) => handleChange('version', e.target.value)}
                      placeholder="z.B. 2023"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="registered_name">Registrierter Name</Label>
                    <Input
                      id="registered_name"
                      value={formData.registered_name || ''}
                      onChange={(e) => handleChange('registered_name', e.target.value)}
                      placeholder="Name der Registrierung"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="email">E-Mail-Adresse</Label>
                    <Input
                      id="email"
                      type="email"
                      value={formData.email || ''}
                      onChange={(e) => handleChange('email', e.target.value)}
                      placeholder="email@example.com"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="order_number">Bestellnummer</Label>
                    <Input
                      id="order_number"
                      value={formData.order_number || ''}
                      onChange={(e) => handleChange('order_number', e.target.value)}
                      placeholder="Bestell- oder Rechnungsnummer"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="icon">Icon / Bild</Label>
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded bg-brand-soft flex items-center justify-center overflow-hidden">
                        {formData.icon ? (
                          <img src={formData.icon} alt="" className="w-full h-full object-cover" />
                        ) : (
                          <span className="text-xs text-gray-500">Kein Bild</span>
                        )}
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <input
                          id="icon"
                          type="file"
                          accept="image/*"
                          onChange={handleIconUpload}
                          className="min-w-0 max-w-full text-sm"
                        />
                        {formData.icon && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => handleChange('icon', '')}
                          >
                            Entfernen
                          </Button>
                        )}
                      </div>
                    </div>
                    <p className="text-xs text-gray-500">PNG/JPG/GIF, max. 512 KB</p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <Checkbox
                    id="is_archived"
                    checked={formData.is_archived === 1}
                    onCheckedChange={(checked) => handleChange('is_archived', checked ? 1 : 0)}
                  />
                  <Label htmlFor="is_archived">Archiviert</Label>
                </div>
              </TabsContent>

              <TabsContent value="keys" className="px-6 py-4 space-y-4 mt-0 min-h-0">
                <div className="space-y-2">
                  <Label htmlFor="license_key">Lizenzschlüssel</Label>
                  {isEditing && !copyEnabled ? (
                    <div className="h-24 rounded border border-line-strong bg-shell-surface flex items-center justify-center text-sm text-gray-500 select-none">
                      Ausgeblendet (Kopieren deaktiviert)
                    </div>
                  ) : (
                    <Textarea
                      id="license_key"
                      value={formData.license_key || ''}
                      onChange={(e) => handleChange('license_key', e.target.value)}
                      placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
                      rows={3}
                    />
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="additional_key">Zusätzlicher Schlüssel</Label>
                  {isEditing && !copyEnabled ? (
                    <div className="h-20 rounded border border-line-strong bg-shell-surface flex items-center justify-center text-sm text-gray-500 select-none">
                      Ausgeblendet (Kopieren deaktiviert)
                    </div>
                  ) : (
                    <Textarea
                      id="additional_key"
                      value={formData.additional_key || ''}
                      onChange={(e) => handleChange('additional_key', e.target.value)}
                      placeholder="Zusätzlicher Lizenzschlüssel"
                      rows={2}
                    />
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="download_url">Download-URL</Label>
                  {isEditing && !copyEnabled ? (
                    <a
                      href={formData.download_url || '#'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-sm text-brand hover:underline copy-url"
                    >
                      {formData.download_url || 'Keine URL'}
                    </a>
                  ) : (
                    <Input
                      id="download_url"
                      type="url"
                      value={formData.download_url || ''}
                      onChange={(e) => handleChange('download_url', e.target.value)}
                      placeholder="https://..."
                    />
                  )}
                  {!copyEnabled && isEditing && (
                    <p className="text-xs text-gray-500">Nur die URL ist anklickbar.</p>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="account" className="px-6 py-4 space-y-4 mt-0 min-h-0">
                <div className="space-y-2">
                  <Label htmlFor="username">Benutzername</Label>
                  {isEditing && !copyEnabled ? (
                    <div className="h-10 rounded border border-line-strong bg-shell-surface flex items-center px-3 text-sm text-gray-500 select-none">
                      Ausgeblendet (Kopieren deaktiviert)
                    </div>
                  ) : (
                    <Input
                      id="username"
                      value={formData.username || ''}
                      onChange={(e) => handleChange('username', e.target.value)}
                      placeholder="Benutzername für Hersteller-Website"
                    />
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="password">Kennwort</Label>
                  {isEditing && !copyEnabled ? (
                    <div className="h-10 rounded border border-line-strong bg-shell-surface flex items-center px-3 text-sm text-gray-500 select-none">
                      Ausgeblendet (Kopieren deaktiviert)
                    </div>
                  ) : (
                    <div className="relative">
                      <Input
                        id="password"
                        type={showPassword ? 'text' : 'password'}
                        value={formData.password || ''}
                        onChange={(e) => handleChange('password', e.target.value)}
                        placeholder="Kennwort"
                        className="pr-20"
                      />
                      {/* A masked password field cannot be copied from, so it has its own button. */}
                      <button
                        type="button"
                        title="Kennwort kopieren"
                        aria-label="Kennwort kopieren"
                        disabled={!formData.password}
                        onClick={async () => {
                          const ok = await copyText(formData.password || '');
                          if (ok) toast.success('Kennwort kopiert');
                          else toast.error('Kopieren fehlgeschlagen');
                        }}
                        className="absolute right-10 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 disabled:opacity-40"
                      >
                        <Copy className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        title={showPassword ? 'Kennwort verbergen' : 'Kennwort anzeigen'}
                        aria-label={showPassword ? 'Kennwort verbergen' : 'Kennwort anzeigen'}
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                      >
                        {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="two_fa_secret">2FA-Geheimnis</Label>
                  {isEditing && !copyEnabled ? (
                    <div className="h-10 rounded border border-line-strong bg-shell-surface flex items-center px-3 text-sm text-gray-500 select-none">
                      Ausgeblendet (Kopieren deaktiviert)
                    </div>
                  ) : (
                    <div className="relative">
                      <Input
                        id="two_fa_secret"
                        type={showSecret ? 'text' : 'password'}
                        autoComplete="off"
                        aria-describedby="two_fa_hint"
                        value={formData.two_fa_secret || ''}
                        onChange={(e) => handleChange('two_fa_secret', e.target.value)}
                        placeholder="Geheimnis oder otpauth://-Link"
                        className="pr-10"
                      />
                      <button
                        type="button"
                        title={showSecret ? 'Geheimnis verbergen' : 'Geheimnis anzeigen'}
                        aria-label={showSecret ? 'Geheimnis verbergen' : 'Geheimnis anzeigen'}
                        onClick={() => setShowSecret(!showSecret)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                      >
                        {showSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  )}
                  <p id="two_fa_hint" className="text-sm text-gray-600">
                    Der Hersteller zeigt das Geheimnis beim Einrichten der Zwei-Faktor-Anmeldung an, meist unter dem QR-Code.
                    LiVault berechnet daraus den aktuellen Code.
                  </p>
                </div>
              </TabsContent>

              <TabsContent value="attachments" className="px-6 py-4 mt-0 min-h-0">
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <Label>Dateianhänge</Label>
                    {isEditing && (
                      <div className="relative">
                        <input
                          type="file"
                          onChange={handleFileUpload}
                          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                        />
                        <Button type="button" variant="outline" size="sm">
                          <Upload className="h-4 w-4 mr-1" />
                          Datei hochladen
                        </Button>
                      </div>
                    )}
                  </div>

                  <p className="text-sm text-gray-600">
                    {isEditing
                      ? 'Hochladen und Löschen gilt sofort, auch wenn du danach abbrichst.'
                      : 'Speichere die Lizenz zuerst, um Dateien anhängen zu können.'}
                  </p>

                  {attachments.length === 0 ? (
                    <div className="text-center py-8 text-gray-400 border-2 border-dashed border-line rounded-lg">
                      <FileText className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p className="text-sm">Keine Anhänge vorhanden</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {attachments.map((att) => (
                        <div
                          key={att.id}
                          className="flex items-center gap-3 p-3 bg-shell-surface rounded-lg"
                        >
                          <FileText className="h-5 w-5 text-gray-400" />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate">{att.original_name}</p>
                            <p className="text-xs text-gray-500">
                              {(att.file_size / 1024).toFixed(1)} KB
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleDownloadAttachment(att)}
                            className="text-brand hover:underline text-sm"
                          >
                            Öffnen
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteAttachment(att.id)}
                            className="text-red-500 hover:text-red-700"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </TabsContent>
            </ScrollArea>
          </Tabs>

          {isEditing && canManageAccess && license && (
            <DialogFooter className="px-6 py-4 border-t border-line gap-2">
              <div className="flex-1 flex items-center justify-start flex-wrap gap-x-4 gap-y-2 min-w-0">
                <div className="flex items-center gap-1 text-xs text-gray-500 min-w-0">
                  <Users className="h-3.5 w-3.5 flex-shrink-0" />
                  <span className="truncate">
                    Besitzer: {ownerName || (license.owner_user_id != null ? `Benutzer #${license.owner_user_id}` : '—')}
                  </span>
                  {isPrivate ? (
                    <Badge variant="outline" className="bg-[#FEE2E2] text-[#B91C1C] border-[#FECACA] gap-1 flex-shrink-0">
                      <Lock className="h-3 w-3" />
                      Privater Eintrag
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="bg-[#DCFCE7] text-brand-dark border-[#BBF7D0] flex-shrink-0">
                      Geteilt
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Label className="text-xs text-gray-500">Sichtbarkeit</Label>
                  <span className={`text-xs ${isPrivate ? 'text-gray-700 font-medium' : 'text-gray-400'}`}>
                    Privat
                  </span>
                  <Switch
                    checked={!isPrivate}
                    onCheckedChange={handleVisibilityChange}
                    disabled={isVisibilitySaving}
                  />
                  <span className={`text-xs ${isPrivate ? 'text-gray-400' : 'text-gray-700 font-medium'}`}>
                    Gruppe
                  </span>
                  {isVisibilitySaving && <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsShareDialogOpen(true)}
                  className="flex items-center gap-1"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  Freigaben…
                </Button>
              </div>
            </DialogFooter>
          )}
        </form>
        <div
          className="absolute bottom-0 right-0 w-10 h-10 cursor-nwse-resize z-50 flex items-end justify-end p-1"
          onMouseDown={startResizing}
        >
          <div className="w-4 h-4 border-r-4 border-b-4 border-gray-300 rounded-br-sm" />
        </div>
      </DialogContent>

      {license && canManageAccess && (
        <ShareSettingsDialog
          open={isShareDialogOpen}
          licenseId={license.id}
          onClose={() => setIsShareDialogOpen(false)}
        />
      )}
    </Dialog>
  );
}
