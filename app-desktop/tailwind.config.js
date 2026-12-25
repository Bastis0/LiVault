const colors = require("../app/src/shared/tailwind-tokens.cjs")

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./index.html", "./src/**/*.{ts,tsx}", "../app/src/shared/**/*.tsx"],
  theme: {
    extend: {
      // Color tokens of the selectable designs, shared with the web app.
      colors,
      fontFamily: { sans: ["var(--lv-font)", "system-ui", "sans-serif"] },
    },
  },
  plugins: [],
}
