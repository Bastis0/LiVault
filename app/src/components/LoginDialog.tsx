import { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { User, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';

interface LoginDialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onLogin: () => void;
}

export function LoginDialog({ open = true, onOpenChange, onLogin }: LoginDialogProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [twoFAToken, setTwoFAToken] = useState('');
  const [requires2FA, setRequires2FA] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    setRequires2FA(false);
    setTwoFAToken('');
  }, [username, password]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);

    try {
      await api.login({ username, password, token: requires2FA ? twoFAToken : undefined });
      toast.success('Erfolgreich angemeldet');
      onLogin();
    } catch (error) {
      if ((error as { requires2fa?: boolean }).requires2fa) {
        setRequires2FA(true);
        toast.error('2FA-Code erforderlich');
      } else {
        toast.error((error as { message?: string }).message || 'Anmeldung fehlgeschlagen');
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader className="!text-center">
          <img src="/LiVault_Icon.png" alt="" className="mx-auto mb-4 h-16 w-16" />
          <DialogTitle className="text-2xl font-bold">
            LiVault
          </DialogTitle>
          <p className="text-gray-500 mt-2">
            Melden Sie sich an, um Ihre Lizenzen zu verwalten
          </p>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4 mt-6">
          <div className="space-y-2">
            <Label htmlFor="username">Benutzername</Label>
            <div className="relative">
              <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
              <Input
                id="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
                className="pl-10"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="password">Passwort</Label>
            <div className="relative">
              <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="pl-10"
                required
              />
            </div>
          </div>

          {requires2FA && (
            <div className="space-y-2">
              <Label htmlFor="twofa">2FA-Code</Label>
              <Input
                id="twofa"
                value={twoFAToken}
                onChange={(e) => setTwoFAToken(e.target.value)}
                placeholder="123456"
                inputMode="numeric"
                autoCapitalize="none"
                autoCorrect="off"
                required
              />
            </div>
          )}

          <Button
            type="submit"
            className="w-full bg-brand hover:bg-brand-dark text-white"
            disabled={isLoading}
          >
            {isLoading ? 'Anmelden...' : 'Anmelden'}
          </Button>
        </form>

        <div className="mt-4 text-center text-sm text-gray-500">
          <p>Standard: admin / admin123</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
