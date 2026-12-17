// ─────────────────────────────────────────────────────────────
// src/components/brand/Brand.jsx  —  Sellspark logo pieces
// ─────────────────────────────────────────────────────────────
// BrandMark     the "A." mark on a white tile (works on dark and light)
// BrandWordmark "Sellspark" in the logo's orange with the teal dot (sharp at any size)
// BrandLogo     mark + wordmark side by side
// logoUrl       the full logo image — for print pages
// ─────────────────────────────────────────────────────────────

import markUrl from '../../assets/brand/allatone-mark.png';
import logoUrl from '../../assets/brand/allatone-logo.png';

export { markUrl, logoUrl };

const ORANGE = '#f1a514';
const TEAL = '#3bd8c8';

export function BrandMark({ size = 40, className = '' }) {
  return (
    <span className={`inline-flex shrink-0 items-center justify-center overflow-hidden shadow-sm ${className}`}
      style={{ background: '#ffffff', width: size, height: size, borderRadius: Math.round(size * 0.26), padding: Math.max(2, Math.round(size * 0.08)) }}>
      <img src={markUrl} alt="Sellspark" className="h-full w-full object-contain" draggable="false" />
    </span>
  );
}

// `dark` is kept for callers — the orange works on light and dark backgrounds
// eslint-disable-next-line no-unused-vars
export function BrandWordmark({ dark = false, size = 20, className = '' }) {
  return (
    <span className={`font-extrabold leading-none tracking-tight ${className}`} style={{ fontSize: size, color: ORANGE }}>
      Sellspark<span style={{ color: TEAL }}>.</span>
    </span>
  );
}

export function BrandLogo({ dark = false, size = 40, className = '' }) {
  return (
    <span className={`inline-flex items-center gap-3 ${className}`}>
      <BrandMark size={size} />
      <BrandWordmark dark={dark} size={Math.round(size * 0.55)} />
    </span>
  );
}
