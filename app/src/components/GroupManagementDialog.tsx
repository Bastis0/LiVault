import { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';

import { toast } from 'sonner';
import type { Group, Permission } from '@/types';
import { api } from '@/lib/api';
import { 
  Shield, 
  Plus, 
  Trash2, 
  Edit2, 
  Check,
  Users,
  Key
} from 'lucide-react';

interface GroupManagementDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function GroupManagementDialog({ open, onOpenChange }: GroupManagementDialogProps) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [selectedGroup, setSelectedGroup] = useState<Group | null>(null);
  const [groupPermissions, setGroupPermissions] = useState<Permission[]>([]);
  const [isEditing, setIsEditing] = useState(false);
  const [isManagingPermissions, setIsManagingPermissions] = useState(false);
  const [formData, setFormData] = useState({
    name: '',
    description: ''
  });

  useEffect(() => {
    if (open) {
      loadGroups();
      loadPermissions();
    }
  }, [open]);

  const loadGroups = async () => {
    try {
      const data = await api.getGroups();
      setGroups(data);
    } catch {
      toast.error('Fehler beim Laden der Gruppen');
    }
  };

  const loadPermissions = async () => {
    try {
      const data = await api.getPermissions();
      setPermissions(data);
    } catch {
      toast.error('Fehler beim Laden der Berechtigungen');
    }
  };

  const loadGroupPermissions = async (groupId: number) => {
    try {
      const data = await api.getGroupPermissions(groupId);
      setGroupPermissions(data);
    } catch {
      toast.error('Fehler beim Laden der Gruppenberechtigungen');
    }
  };

  const handleAdd = () => {
    setIsEditing(true);
    setSelectedGroup(null);
    setFormData({ name: '', description: '' });
  };

  const handleEdit = (group: Group) => {
    setIsEditing(true);
    setSelectedGroup(group);
    setFormData({
      name: group.name,
      description: group.description || ''
    });
  };

  const handleManagePermissions = async (group: Group) => {
    setSelectedGroup(group);
    await loadGroupPermissions(group.id);
    setIsManagingPermissions(true);
  };

  const handleSave = async () => {
    try {
      if (selectedGroup) {
        await api.updateGroup(selectedGroup.id, formData);
        toast.success('Gruppe aktualisiert');
      } else {
        await api.createGroup(formData);
        toast.success('Gruppe erstellt');
      }
      setIsEditing(false);
      loadGroups();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Speichern fehlgeschlagen');
    }
  };

  const handleDelete = async (id: number) => {
    if (!confirm('Sind Sie sicher, dass Sie diese Gruppe löschen möchten?')) {
      return;
    }
    try {
      await api.deleteGroup(id);
      toast.success('Gruppe gelöscht');
      loadGroups();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Löschen fehlgeschlagen');
    }
  };

  const handleTogglePermission = async (permissionId: number) => {
    if (!selectedGroup) return;

    const hasPermission = groupPermissions.some(p => p.id === permissionId);
    
    try {
      if (hasPermission) {
        await api.removeGroupPermission(selectedGroup.id, permissionId);
        setGroupPermissions(prev => prev.filter(p => p.id !== permissionId));
        toast.success('Berechtigung entfernt');
      } else {
        await api.addGroupPermission(selectedGroup.id, permissionId);
        const perm = permissions.find(p => p.id === permissionId);
        if (perm) {
          setGroupPermissions(prev => [...prev, perm]);
        }
        toast.success('Berechtigung hinzugefügt');
      }
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Aktion fehlgeschlagen');
    }
  };

  const getPermissionLabel = (name: string) => {
    const labels: Record<string, string> = {
      'licenses.view': 'Lizenzen anzeigen',
      'licenses.create': 'Lizenzen erstellen',
      'licenses.edit': 'Lizenzen bearbeiten',
      'licenses.delete': 'Lizenzen löschen',
      'users.view': 'Benutzer anzeigen',
      'users.manage': 'Benutzer verwalten',
      'groups.view': 'Gruppen anzeigen',
      'groups.manage': 'Gruppen verwalten',
      'backup.restore': 'Backup & Restore',
      'admin': 'Administrator'
    };
    return labels[name] || name;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] p-0 overflow-hidden">
        <DialogHeader className="px-6 py-4 border-b border-line">
          <DialogTitle className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-brand" />
            Gruppenverwaltung
          </DialogTitle>
        </DialogHeader>

        {isEditing ? (
          <div className="px-6 py-4 space-y-4">
            <div className="space-y-2">
              <Label htmlFor="name">Gruppenname *</Label>
              <Input
                id="name"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="description">Beschreibung</Label>
              <Input
                id="description"
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              />
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setIsEditing(false)}>
                Abbrechen
              </Button>
              <Button onClick={handleSave} className="bg-brand hover:bg-brand-dark">
                {selectedGroup ? 'Speichern' : 'Erstellen'}
              </Button>
            </DialogFooter>
          </div>
        ) : isManagingPermissions ? (
          <div className="flex flex-col h-[60vh]">
            <div className="px-6 py-3 border-b border-line flex items-center justify-between">
              <div>
                <p className="font-medium">{selectedGroup?.name}</p>
                <p className="text-sm text-gray-500">Berechtigungen verwalten</p>
              </div>
              <Button variant="outline" size="sm" onClick={() => setIsManagingPermissions(false)}>
                Zurück
              </Button>
            </div>

            <ScrollArea className="flex-1 p-6">
              <div className="space-y-2">
                {permissions.map((permission) => {
                  const isGranted = groupPermissions.some(p => p.id === permission.id);
                  return (
                    <div
                      key={permission.id}
                      onClick={() => handleTogglePermission(permission.id)}
                      className={`
                        flex items-center justify-between p-3 rounded-lg cursor-pointer transition-colors
                        ${isGranted ? 'bg-brand-soft' : 'bg-shell-surface hover:bg-shell-hover'}
                      `}
                    >
                      <div>
                        <p className="font-medium">{getPermissionLabel(permission.name)}</p>
                        <p className="text-sm text-gray-500">{permission.description}</p>
                      </div>
                      {isGranted && (
                        <Check className="h-5 w-5 text-brand" />
                      )}
                    </div>
                  );
                })}
              </div>
            </ScrollArea>
          </div>
        ) : (
          <>
            <div className="px-6 py-3 border-b border-line flex justify-between items-center">
              <p className="text-sm text-gray-600">
                {groups.length} Gruppen
              </p>
              <Button onClick={handleAdd} size="sm" className="bg-brand hover:bg-brand-dark">
                <Plus className="h-4 w-4 mr-1" />
                Gruppe hinzufügen
              </Button>
            </div>

            <ScrollArea className="h-[50vh]">
              <div className="divide-y divide-line">
                {groups.map((group) => (
                  <div key={group.id} className="px-6 py-4 hover:bg-shell-surface">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-full bg-brand-soft flex items-center justify-center">
                          <Users className="h-5 w-5 text-brand" />
                        </div>
                        <div>
                          <p className="font-medium">{group.name}</p>
                          {group.description && (
                            <p className="text-sm text-gray-500">{group.description}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleManagePermissions(group)}
                        >
                          <Key className="h-4 w-4 mr-1" />
                          Berechtigungen
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleEdit(group)}
                        >
                          <Edit2 className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleDelete(group.id)}
                          className="text-red-600 hover:text-red-700"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
