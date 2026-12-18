/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: "#0b0c0a",
        paper: "#f3eee2",
        accent: "#d8ff3e",
        muted: "#9b998d",
        line: "#d6cdb9",
      },
      fontFamily: {
        sans: ["Archivo", "Helvetica Neue", "Arial", "sans-serif"],
        serif: ["Instrument Serif", "Times New Roman", "serif"],
      },
    },
  },
  plugins: [],
};
