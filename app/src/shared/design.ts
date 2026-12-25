// The two selectable designs. Shared by the web app and the clients (app-desktop
// imports this folder), so keep it free of imports that only one of them has.
export type Design = 'classic' | 'timeline';

export const DEFAULT_DESIGN: Design = 'classic';

export const DESIGNS: ReadonlyArray<{ id: Design; name: string; description: string }> = [
  {
    id: 'classic',
    name: 'Classic',
    description: 'Hell und grün. Die Lizenz steht als Karte mit eigenem Muster neben der Liste.',
  },
  {
    id: 'timeline',
    name: 'Timeline',
    description: 'Hell und marineblau. Ein Kalender über der Liste zeigt die verbleibenden Tage.',
  },
];

export function isDesign(value: unknown): value is Design {
  return DESIGNS.some((d) => d.id === value);
}

/** Switches the color tokens (themes.css reads the attribute). */
export function applyDesign(design: Design): void {
  document.documentElement.dataset.design = design;
}
