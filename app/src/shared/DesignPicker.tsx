// Choice between the two designs, with a small sketch of each.
import { DESIGNS, type Design } from './design';

function Sketch({ design }: { design: Design }) {
  const lines = [0, 1, 2, 3, 4];
  return design === 'classic' ? (
    <svg viewBox="0 0 160 90" className="block w-full" aria-hidden="true">
      <path d="M0 0h160v90H0z" fill="#fff" /><path d="M0 0h26v90H0z" fill="#E3EAE6" /><path d="M102 0h58v90h-58z" fill="#E3EAE6" />
      {lines.map((i) => <path key={i} d={`M34 ${14 + i * 15}h60v4h-60z`} fill={i ? '#D3DDD8' : '#0E6B4D'} />)}
      <path d="M109 8h44v30h-44z" fill="#0B4635" /><circle cx="143" cy="16" r="7" fill="none" stroke="#7FD1AE" strokeWidth="3" strokeDasharray="1 1" />
      <path d="M109 38h44v44h-44z" fill="#fff" /><path d="M114 52h34v8h-34z" fill="#0E6B4D" />
    </svg>
  ) : (
    <svg viewBox="0 0 160 90" className="block w-full" aria-hidden="true">
      <path d="M0 0h160v90H0z" fill="#fff" /><path d="M0 0h26v90H0z" fill="#0F2742" /><path d="M26 0h134v46H26z" fill="#EDF2F8" />
      {[0, 1, 2, 3].map((r) => <path key={r} d={`M34 ${17 + r * 5}h62`} stroke="#B9C6D8" strokeWidth="3.500" strokeDasharray="3.5 1.5" />)}
      {[0, 1, 2, 3].map((r) => <path key={r} d={`M99 ${17 + r * 5}h53`} stroke="#1450C4" strokeWidth="3.500" strokeDasharray="3.5 1.5" />)}
      <path d="M34 7h50v4H34z" fill="#0F2742" />
      {[0, 1, 2].map((i) => <path key={i} d={`M34 ${54 + i * 11}h118v4H34z`} fill="#DAE2ED" />)}
    </svg>
  );
}

export function DesignPicker({ value, onChange }: { value: Design; onChange: (design: Design) => void }) {
  return (
    <fieldset>
      <legend className="mb-3 text-sm text-gray-600">Das Design wechselt sofort und lässt sich jederzeit umstellen.</legend>
      <div className="grid grid-cols-2 gap-3">
        {DESIGNS.map((d) => (
          <label
            key={d.id}
            className={`cursor-pointer overflow-hidden rounded-lg border-2 bg-white focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand ${
              value === d.id ? 'border-brand' : 'border-line hover:border-line-strong'
            }`}
          >
            <Sketch design={d.id} />
            <span className="block border-t border-line p-3">
              <span className="flex items-center gap-2 font-semibold text-ink">
                <input type="radio" name="design" value={d.id} checked={value === d.id} onChange={() => onChange(d.id)} className="h-4 w-4 accent-brand" />
                {d.name}
              </span>
              <span className="mt-1 block text-sm text-gray-600">{d.description}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
