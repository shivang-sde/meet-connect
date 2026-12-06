// ─────────────────────────────────────────────────────────────
// tailwind.config.js  —  Corporate Professional Theme
// ─────────────────────────────────────────────────────────────
// REPLACE your existing tailwind.config.js with this.
// Adds deep blue primary, slate neutrals, and professional spacing.
// ─────────────────────────────────────────────────────────────

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        // Deep navy primary — corporate, trust-focused
        brand: {
          50:  '#f0f4fa',
          100: '#dde7f3',
          200: '#bccfeb',
          300: '#8eaedb',
          400: '#5d88c8',
          500: '#3a68b3',
          600: '#2c52a0',     // primary
          700: '#264388',
          800: '#22396f',
          900: '#1f3260',
          950: '#0f1a3a',     // deepest accent
        },
        // Refined slate for backgrounds & text
        slate: {
          50:  '#f8fafc',
          100: '#f1f5f9',
          200: '#e2e8f0',
          300: '#cbd5e1',
          400: '#94a3b8',
          500: '#64748b',
          600: '#475569',
          700: '#334155',
          800: '#1e293b',
          900: '#0f172a',
          950: '#020617',
        },
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        display: ['"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
      },
      boxShadow: {
        'card':       '0 1px 3px 0 rgb(15 23 42 / 0.04), 0 1px 2px -1px rgb(15 23 42 / 0.04)',
        'card-hover': '0 4px 12px -2px rgb(15 23 42 / 0.08), 0 2px 4px -2px rgb(15 23 42 / 0.04)',
        'elevated':   '0 8px 24px -4px rgb(15 23 42 / 0.12), 0 4px 8px -4px rgb(15 23 42 / 0.06)',
      },
      animation: {
        'slide-in-right': 'slideInRight 0.3s ease-out',
        'fade-in': 'fadeIn 0.2s ease-out',
      },
      keyframes: {
        slideInRight: {
          '0%':   { transform: 'translateX(100%)' },
          '100%': { transform: 'translateX(0)' },
        },
        fadeIn: {
          '0%':   { opacity: '0' },
          '100%': { opacity: '1' },
        },
      },
    },
  },
  plugins: [],
};
