import { Checkbox } from '@/components/ui/checkbox';

const CHOICES = [90, 60, 30, 14, 7, 1];

interface LeadPickerProps {
  value: number[];
  /** Values set in another way stay selectable. */
  saved: number[];
  onChange: (leads: number[]) => void;
}

/** How many days before the expiry date a reminder is sent. */
export function LeadPicker({ value, saved, onChange }: LeadPickerProps) {
  const choices = [...new Set([...CHOICES, ...saved])].sort((a, b) => b - a);
  return (
    <fieldset>
      <legend className="mb-1 text-sm text-gray-600">Vorlauf</legend>
      <div className="flex flex-wrap gap-x-5">
        {choices.map((days) => (
          <label key={days} className="flex min-h-11 cursor-pointer items-center gap-2 sm:min-h-9">
            <Checkbox
              checked={value.includes(days)}
              onCheckedChange={(on) => onChange((on ? [...value, days] : value.filter((d) => d !== days)).sort((a, b) => b - a))}
            />
            {days === 1 ? '1 Tag' : `${days} Tage`}
          </label>
        ))}
      </div>
      {value.length === 0 && <p role="alert" className="text-sm font-medium text-red-700">Mindestens einen Vorlauf auswählen.</p>}
    </fieldset>
  );
}
