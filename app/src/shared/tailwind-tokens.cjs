// Tailwind colors backed by themes.css; used by both Tailwind configs.
const token = (name) => `rgb(var(--lv-${name}) / <alpha-value>)`;

module.exports = {
  brand: { DEFAULT: token('brand'), dark: token('brand-dark'), soft: token('brand-soft') },
  shell: { bg: token('bg'), surface: token('surface'), hover: token('hover') },
  line: { DEFAULT: token('line'), strong: token('line-strong') },
  ink: token('ink'),
  side: {
    DEFAULT: token('side'),
    ink: token('side-ink'),
    muted: token('side-muted'),
    hover: token('side-hover'),
    active: token('side-active'),
    'active-ink': token('side-active-ink'),
    line: token('side-line'),
  },
};
