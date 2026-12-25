import { useCallback, useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast } from 'sonner';
import { Loader2, Share2, X } from 'lucide-react';
import type { LicenseShare } from '@/types';
import { api } from '@/lib/api';

type Directory = Awaited<ReturnType<typeof api.getDirectory>>;

interface ShareSettingsDialogProps {
  licenseId: number;
  open: boolean;
  onClose: () => void;
}

export function ShareSettingsDialog({ licenseId, open, onClose }: ShareSettingsDialogProps) {
  const [shares, setShares] = useState<LicenseShare[]>([]);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [addType, setAddType] = useState<'user' | 'group'>('user');
  const [addTargetId, setAddTargetId] = useState('');
  const [canEdit, setCanEdit] = useState(false);
  const [isAdding, setIsAdding] = useState(false);

  const refetchShares = useCallback(async (): Promise<LicenseShare[]> => {
    const updated = await api.getShares(licenseId);
    setShares(updated);
    return updated;
  }, [licenseId]);

  useEffect(() => {
    if (!open || !licenseId) return;
    let cancelled = false;
    setIsLoading(true);
    setAddType('user');
    setAddTargetId('');
    setCanEdit(false);
    Promise.all([refetchShares(), api.getDirectory()])
      .then(([shareList, dir]) => {
        if (cancelled) return;
        setShares(shareList);
        setDirectory(dir);
      })
      .catch((error) => {
        if (!cancelled) {
          toast.error((error as { message?: string }).message || 'Freigaben konnten nicht geladen werden');
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, licenseId, refetchShares]);

  const resolveShareLabel = (share: LicenseShare, dir: Directory | null): string => {
    if (share.user_id !== null && typeof share.user_id !== 'undefined') {
      const user = dir?.users.find(u => u.id === share.user_id);
      return user ? (user.full_name || user.username) : `Benutzer #${share.user_id}`;
    }
    const group = dir?.groups.find(g => g.id === share.group_id);
    return group ? group.name : `Gruppe #${share.group_id ?? '?'}`;
  };

  const handleAdd = async () => {
    const targetId = Number(addTargetId);
    if (!targetId) {
      toast.error(addType === 'user' ? 'Bitte einen Nutzer auswählen' : 'Bitte eine Gruppe auswählen');
      return;
    }
    setIsAdding(true);
    try {
      await api.addShare(licenseId, addType === 'user'
        ? { user_id: targetId, can_edit: canEdit }
        : { group_id: targetId, can_edit: canEdit });
      toast.success('Freigabe hinzugefügt');
      await refetchShares();
      setAddTargetId('');
      setCanEdit(false);
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Hinzufügen fehlgeschlagen');
    } finally {
      setIsAdding(false);
    }
  };

  const handleRemove = async (shareId: number) => {
    setRemovingId(shareId);
    try {
      await api.removeShare(licenseId, shareId);
      toast.success('Freigabe entfernt');
      await refetchShares();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Entfernen fehlgeschlagen');
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-lg bg-white">
        <DialogHeader>
          <DialogTitle className="text-xl flex items-center gap-2">
            <Share2 className="h-5 w-5" />
            Freigaben
          </DialogTitle>
          <DialogDescription>
            Verwalten Sie, welche Nutzer und Gruppen diesen Eintrag sehen dürfen.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-64">
          <div className="space-y-2 pr-3">
            {isLoading ? (
              <div className="flex items-center justify-center gap-2 py-6 text-sm text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                Lade Freigaben…
              </div>
            ) : shares.length === 0 ? (
              <div className="text-center py-6 text-gray-400 text-sm border-2 border-dashed border-line rounded-lg">
                Keine Freigaben vorhanden
              </div>
            ) : (
              shares.map((share) => (
                <div
                  key={share.id}
                  className="flex items-center gap-3 p-3 bg-shell-surface rounded-lg"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">
                      {resolveShareLabel(share, directory)}
                    </p>
                    <p className="text-xs text-gray-500">
                      Typ {share.user_id !== null ? 'Nutzer' : 'Gruppe'} · Rechte {share.can_edit === 1 ? 'Bearbeiten' : 'Ansicht'}
                    </p>
                  </div>
                  <ShareBadge share={share} />
                  <button
                    type="button"
                    onClick={() => handleRemove(share.id)}
                    disabled={removingId !== null}
                    className="text-red-500 hover:text-red-700 disabled:opacity-50"
                  >
                    {removingId === share.id ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <X className="h-4 w-4" />
                    )}
                  </button>
                </div>
              ))
            )}
          </div>
        </ScrollArea>

        <div className="border-t border-line pt-4 space-y-3">
          <p className="text-sm font-medium text-gray-700">Freigabe hinzufügen</p>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="share-type" className="text-xs text-gray-500">Typ</label>
              <select
                id="share-type"
                value={addType}
                onChange={(e) => {
                  setAddType(e.target.value as 'user' | 'group');
                  setAddTargetId('');
                }}
                className="w-full h-10 px-3 rounded-md border border-input bg-background text-sm"
              >
                <option value="user">Nutzer</option>
                <option value="group">Gruppe</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="share-target" className="text-xs text-gray-500">
                {addType === 'user' ? 'Nutzer' : 'Gruppe'}
              </label>
              <select
                id="share-target"
                value={addTargetId}
                onChange={(e) => setAddTargetId(e.target.value)}
                className="w-full h-10 px-3 rounded-md border border-input bg-background text-sm"
              >
                <option value="">Bitte auswählen</option>
                {addType === 'user'
                  ? (directory?.users ?? []).map((u) => (
                      <option key={u.id} value={u.id}>{u.full_name || u.username}</option>
                    ))
                  : (directory?.groups ?? []).map((g) => (
                      <option key={g.id} value={g.id}>{g.name}</option>
                    ))}
              </select>
            </div>
          </div>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Checkbox
                id="share-can-edit"
                checked={canEdit}
                onCheckedChange={(checked) => setCanEdit(checked === true)}
              />
              <label htmlFor="share-can-edit" className="text-sm">
                Bearbeiten erlauben
              </label>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleAdd}
              disabled={isAdding || !addTargetId}
            >
              {isAdding && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              Hinzufügen
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ShareBadge({ share }: { share: LicenseShare }) {
  return share.can_edit === 1 ? (
    <Badge variant="outline" className="bg-[#FEF9C3] text-[#854D0E] border-[#FDE68A] flex-shrink-0">
      Bearbeiten
    </Badge>
  ) : (
    <Badge variant="outline" className="bg-shell-surface text-gray-600 border-line flex-shrink-0">
      Ansicht
    </Badge>
  );
}
