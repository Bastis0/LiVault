import { Input } from '@/components/ui/input';
import { MIN_PASSPHRASE_LENGTH, type PassphraseEntry } from '@/lib/passphrase';

/** New passphrase, typed twice. id: prefix for the two inputs. */
export function PassphraseFields({ id, value, onChange }: {
  id: string;
  value: PassphraseEntry;
  onChange: (value: PassphraseEntry) => void;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div>
        <label htmlFor={id} className="mb-1 block text-sm text-gray-600">Passphrase (mindestens {MIN_PASSPHRASE_LENGTH} Zeichen)</label>
        <Input id={id} type="password" autoComplete="new-password" value={value.first} onChange={(e) => onChange({ ...value, first: e.target.value })} className="h-10 bg-white" />
      </div>
      <div>
        <label htmlFor={`${id}-2`} className="mb-1 block text-sm text-gray-600">Wiederholen</label>
        <Input id={`${id}-2`} type="password" autoComplete="new-password" value={value.second} onChange={(e) => onChange({ ...value, second: e.target.value })} className="h-10 bg-white" />
      </div>
    </div>
  );
}
