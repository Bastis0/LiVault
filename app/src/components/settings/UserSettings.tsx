import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { toast } from 'sonner';
import type { User } from '@/types';
import { api } from '@/lib/api';
import { 
  Plus, 
  Trash2, 
  Edit2,
  Shield
} from 'lucide-react';

export function UserSettings() {
  const [users, setUsers] = useState<User[]>([]);
  const [isEditing, setIsEditing] = useState(false);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [formData, setFormData] = useState({
    username: '',
    email: '',
    fullName: '',
    password: '',
    isActive: true,
    role: 'user' as 'admin' | 'user',
    copyEnabled: true
  });

  useEffect(() => {
    loadUsers();
  }, []);

  const loadUsers = async () => {
    try {
      const data = await api.getUsers();
      setUsers(data);
    } catch {
      toast.error('Fehler beim Laden der Benutzer');
    }
  };

  const handleAdd = () => {
    setIsEditing(true);
    setEditingUser(null);
    setFormData({
      username: '',
      email: '',
      fullName: '',
      password: '',
      isActive: true,
      role: 'user',
      copyEnabled: true
    });
  };

  const handleEdit = (user: User) => {
    setIsEditing(true);
    setEditingUser(user);
    setFormData({
      username: user.username,
      email: user.email,
      fullName: user.full_name || '',
      password: '',
      isActive: user.is_active === 1,
      role: user.is_admin === 1 ? 'admin' : 'user',
      copyEnabled: (user.copy_enabled ?? 1) === 1
    });
  };

  const handleSave = async () => {
    try {
      if (editingUser) {
        await api.updateUser(editingUser.id, {
          email: formData.email,
          full_name: formData.fullName,
          is_active: formData.isActive ? 1 : 0,
          is_admin: formData.role === 'admin' ? 1 : 0,
          copy_enabled: formData.copyEnabled ? 1 : 0,
          password: formData.password || undefined
        });
        toast.success('Benutzer aktualisiert');
      } else {
        if (!formData.password) {
          toast.error('Passwort ist erforderlich');
          return;
        }
        await api.createUser({
          username: formData.username,
          email: formData.email,
          full_name: formData.fullName,
          password: formData.password,
          is_active: formData.isActive ? 1 : 0,
          is_admin: formData.role === 'admin' ? 1 : 0,
          copy_enabled: formData.copyEnabled ? 1 : 0
        });
        toast.success('Benutzer erstellt');
      }
      setIsEditing(false);
      loadUsers();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Speichern fehlgeschlagen');
    }
  };

  const handleDelete = async (user: User) => {
    if (!confirm(
      `Benutzer „${user.username}“ löschen?\n\n` +
      'Die Apps dieses Benutzers löschen beim nächsten Kontakt alle Serverdaten, auch noch nicht übertragene Änderungen. ' +
      'Seine Lizenzen bleiben auf dem Server. Nicht geteilte sehen danach nur noch Administratoren.'
    )) {
      return;
    }
    try {
      await api.deleteUser(user.id);
      toast.success('Benutzer gelöscht');
      loadUsers();
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Löschen fehlgeschlagen');
    }
  };

  const handleReset2FA = async (id: number) => {
    if (!confirm('2FA für diesen Benutzer wirklich zurücksetzen?')) {
      return;
    }
    try {
      await api.resetUser2FA(id);
      toast.success('2FA zurückgesetzt');
      loadUsers();
    } catch (error) {
      toast.error((error as { message?: string }).message || '2FA Reset fehlgeschlagen');
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto text-ink">

        {isEditing ? (
          <div className="max-w-3xl space-y-4 px-4 py-4 sm:px-6">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="username">Benutzername *</Label>
                <Input
                  id="username"
                  value={formData.username}
                  onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                  disabled={!!editingUser}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="email">E-Mail *</Label>
                <Input
                  id="email"
                  type="email"
                  value={formData.email}
                  onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                  required
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="fullName">Vollständiger Name</Label>
              <Input
                id="fullName"
                value={formData.fullName}
                onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="password">
                Passwort {editingUser && '(leer lassen, um nicht zu ändern)'}
              </Label>
              <Input
                id="password"
                type="password"
                value={formData.password}
                onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                required={!editingUser}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Benutzerkonto Aktiviert</Label>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={formData.isActive}
                    onCheckedChange={(checked) => setFormData({ ...formData, isActive: checked })}
                  />
                  <span className="text-sm text-gray-600">
                    {formData.isActive ? 'Aktiviert' : 'Deaktiviert'}
                  </span>
                </div>
              </div>
              <div className="space-y-2">
                <Label>Kopieren erlauben</Label>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={formData.copyEnabled}
                    onCheckedChange={(checked) => setFormData({ ...formData, copyEnabled: checked })}
                  />
                  <span className="text-sm text-gray-600">
                    {formData.copyEnabled ? 'Aktiviert' : 'Deaktiviert'}
                  </span>
                </div>
              </div>
              <div className="space-y-2">
                <Label>Gruppe</Label>
                <RadioGroup
                  value={formData.role}
                  onValueChange={(value) => setFormData({ ...formData, role: value as 'admin' | 'user' })}
                  className="flex items-center gap-4"
                >
                  <label className="flex items-center gap-2">
                    <RadioGroupItem value="admin" />
                    <span className="text-sm">Admin</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <RadioGroupItem value="user" />
                    <span className="text-sm">Benutzer</span>
                  </label>
                </RadioGroup>
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setIsEditing(false)}>
                Abbrechen
              </Button>
              {editingUser?.two_fa_enabled === 1 && (
                <Button
                  variant="outline"
                  onClick={() => handleReset2FA(editingUser.id)}
                  className="text-red-600 border-red-200 hover:bg-red-50"
                >
                  2FA zurücksetzen
                </Button>
              )}
              <Button onClick={handleSave} className="bg-brand hover:bg-brand-dark">
                {editingUser ? 'Speichern' : 'Erstellen'}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="px-4 sm:px-6 py-3 border-b border-line flex justify-between items-center">
              <p className="text-sm text-gray-600">
                {users.length} Benutzer
              </p>
              <Button onClick={handleAdd} size="sm" className="bg-brand hover:bg-brand-dark">
                <Plus className="h-4 w-4 mr-1" />
                Benutzer hinzufügen
              </Button>
            </div>

            <div>
              <div className="divide-y divide-line">
                {users.map((user) => (
                  <div key={user.id} className="px-4 sm:px-6 py-4 hover:bg-shell-surface">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="w-10 h-10 shrink-0 rounded-full bg-brand-soft flex items-center justify-center">
                          <span className="text-brand font-medium">
                            {(user.full_name || user.username).charAt(0).toUpperCase()}
                          </span>
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-medium">{user.full_name || user.username}</p>
                            {user.is_admin === 1 && (
                              <Badge variant="secondary" className="bg-brand text-white">
                                <Shield className="h-3 w-3 mr-1" />
                                Admin
                              </Badge>
                            )}
                            {user.is_admin === 0 && (
                              <Badge variant="secondary" className="bg-shell-hover text-ink">
                                Benutzer
                              </Badge>
                            )}
                            {user.two_fa_enabled === 1 && (
                              <Badge variant="secondary" className="bg-brand-soft text-brand-dark">
                                2FA
                              </Badge>
                            )}
                            {user.is_active === 0 && (
                              <Badge variant="secondary" className="bg-gray-100 text-gray-600">
                                Inaktiv
                              </Badge>
                            )}
                          </div>
                          <p className="truncate text-sm text-gray-600">{user.email}</p>
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`${user.username} bearbeiten`}
                          onClick={() => handleEdit(user)}
                        >
                          <Edit2 className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`${user.username} löschen`}
                          onClick={() => handleDelete(user)}
                          className="text-red-600 hover:text-red-700"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
    </div>
  );
}
