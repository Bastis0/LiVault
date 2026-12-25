/** Labelled input of the settings dialogs. */
export function Field({
  label,
  type,
  value,
  placeholder,
  onChange,
  id,
  inputMode,
  autoComplete,
}: {
  label: string;
  type?: string;
  inputMode?: 'text' | 'url' | 'numeric';
  autoComplete?: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  id: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-stone-600">
        {label}
      </label>
      <input
        id={id}
        type={type ?? 'text'}
        // Phone keyboards capitalise the first letter and "correct" words; user names, URLs and
        // codes are case-sensitive, so all of that is switched off.
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        inputMode={inputMode}
        autoComplete={autoComplete}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-md border border-line-strong px-3 py-2 text-sm outline-none focus:border-brand"
      />
    </div>
  );
}
