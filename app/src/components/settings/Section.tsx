import type { ReactNode } from 'react';

/** Heading and explanation on the left, controls on the right; stacked on phones. */
export function Section({ title, text, children }: { title: string; text?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-x-8 gap-y-4 border-t border-line py-6 first:border-t-0 lg:grid-cols-[15rem_1fr]">
      <div>
        <h3 className="font-semibold">{title}</h3>
        {text && <p className="mt-1 text-sm text-gray-600">{text}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}
