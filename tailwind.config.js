/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Manrope Variable"', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
      },
      colors: {
        ink: {
          950: '#07090c',
          900: '#0c0f14',
          800: '#13171e',
          700: '#1b212b',
          600: '#283040',
        },
        beam: '#f6b545',
      },
      screens: {
        // Tesla's half-height browser window is wide but very short.
        short: { raw: '(max-height: 460px)' },
      },
    },
  },
  plugins: [],
};
