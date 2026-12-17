// Self-contained SVG sprite: product art, brand mark, and UI icons. No external assets.
// Symbols are referenced with <use href="#id" />. Kept in the DOM once per page.

export default function SvgSprite() {
  return (
    <svg className="svg-sprite" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <defs>
        <symbol id="glyph-brand" viewBox="0 0 64 64">
          <circle cx="32" cy="32" r="29" fill="none" stroke="currentColor" strokeWidth="2.4" opacity=".45" />
          <path d="M32 5l6.2 20.8L59 32l-20.8 6.2L32 59l-6.2-20.8L5 32l20.8-6.2z" fill="currentColor" />
          <path d="M32 5l6.2 20.8L32 32l-6.2-6.2z" fill="#ffffff" opacity=".34" />
        </symbol>
        <symbol id="glyph-star" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M32 8l5.4 18.6L56 32l-18.6 5.4L32 56l-5.4-18.6L8 32l18.6-5.4z" />
            <circle cx="32" cy="32" r="3" fill="currentColor" stroke="none" />
          </g>
        </symbol>
        <symbol id="glyph-headphones" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 37v-5a18 18 0 0 1 36 0v5" />
            <rect x="8" y="32" width="12" height="21" rx="6" />
            <rect x="44" y="32" width="12" height="21" rx="6" />
            <path d="M14 41v4M50 41v4" opacity=".45" />
          </g>
        </symbol>
        <symbol id="glyph-keyboard" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="5" y="17" width="54" height="30" rx="7" />
            <path d="M14 26h.01M23 26h.01M32 26h.01M41 26h.01M50 26h.01" strokeWidth="3.8" />
            <path d="M14 34h.01M23 34h.01M32 34h.01M41 34h.01M50 34h.01" strokeWidth="3.8" />
            <path d="M21 42h22" />
          </g>
        </symbol>
        <symbol id="glyph-pour-over" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 8h20l-5 16H27z" />
            <path d="M27 24h10" />
            <path d="M19 28h26v19a6 6 0 0 1-6 6H25a6 6 0 0 1-6-6z" />
            <path d="M45 33h3a4.5 4.5 0 0 1 0 9h-3" />
            <path d="M29 35c1.5 2 1.5 4.5 0 6.5M35 35c1.5 2 1.5 4.5 0 6.5" opacity=".5" />
            <path d="M16 58h32" opacity=".45" />
          </g>
        </symbol>
        <symbol id="glyph-desk-mat" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="7" y="17" width="50" height="30" rx="6" />
            <rect x="12" y="22" width="40" height="20" rx="3.5" strokeDasharray="2.5 4.5" opacity=".55" />
            <path d="M32 27.5l1.7 3.8 3.8 1.7-3.8 1.7-1.7 3.8-1.7-3.8-3.8-1.7 3.8-1.7z" fill="currentColor" stroke="none" opacity=".75" />
          </g>
        </symbol>
        <symbol id="glyph-ssd" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="17" y="7" width="30" height="50" rx="8" />
            <path d="M32 19l2.4 5.6L40 27l-5.6 2.4L32 35l-2.4-5.6L24 27l5.6-2.4z" fill="currentColor" stroke="none" opacity=".8" />
            <path d="M27 47h10" strokeWidth="3.4" />
            <path d="M24 15h16" opacity=".35" />
          </g>
        </symbol>
        <symbol id="glyph-lamp" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 56h26" />
            <path d="M23 56V30" />
            <path d="M23 30l18-22" />
            <path d="M36 8h10l8 15H28z" />
            <path d="M35 29v5M42 29v7M49 29v5" opacity=".55" />
            <path d="M34 15h14" opacity=".35" />
          </g>
        </symbol>
        <symbol id="glyph-mug" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 21h29v23a9 9 0 0 1-9 9H24a9 9 0 0 1-9-9z" />
            <path d="M44 27h4a6 6 0 0 1 0 12h-4" />
            <path d="M15 29h29" opacity=".4" />
            <path d="M24 7c-2 3 2 4.5 0 7.5M32 7c-2 3 2 4.5 0 7.5M40 7c-2 3 2 4.5 0 7.5" opacity=".55" />
          </g>
        </symbol>
        <symbol id="glyph-earbuds" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="22" cy="22" r="6.5" />
            <path d="M22 28.5V39" />
            <circle cx="42" cy="22" r="6.5" />
            <path d="M42 28.5V39" />
            <path d="M12 38h40v10a6 6 0 0 1-6 6H18a6 6 0 0 1-6-6z" />
            <path d="M26 47h12" opacity=".45" />
            <circle cx="22" cy="22" r="1.8" fill="currentColor" stroke="none" opacity=".75" />
            <circle cx="42" cy="22" r="1.8" fill="currentColor" stroke="none" opacity=".75" />
          </g>
        </symbol>
        <symbol id="glyph-laptop-stand" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="18" y="7" width="28" height="19" rx="3" />
            <path d="M11 26h42l-4 6H15z" />
            <path d="M12 39h38l-7 15H9z" />
            <path d="M18 47h14" opacity=".4" />
          </g>
        </symbol>
        <symbol id="glyph-cable" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="5" y="24" width="11" height="16" rx="4" />
            <rect x="48" y="24" width="11" height="16" rx="4" />
            <path d="M16 32c5 0 5-9 10-9s5 18 10 18 5-9 10-9h2" />
            <path d="M20 32h2M42 32h2" opacity=".5" />
            <path d="M27 22l2.6 2.6M36.4 39.4L39 42" opacity=".45" />
          </g>
        </symbol>

        <symbol id="icon-check" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 12.5l5 5L19.5 6.5" /></g>
        </symbol>
        <symbol id="icon-arrow" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h15M13 6l6 6-6 6" /></g>
        </symbol>
        <symbol id="icon-bag" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5.5 8.5h13l1.2 11.5H4.3z" /><path d="M9 8.5V6.8a3 3 0 0 1 6 0v1.7" /></g>
        </symbol>
        <symbol id="icon-plus" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></g>
        </symbol>
        <symbol id="icon-minus" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M5 12h14" /></g>
        </symbol>
        <symbol id="icon-close" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></g>
        </symbol>
        <symbol id="icon-refresh" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 4.5V10h-5.5" /></g>
        </symbol>
        <symbol id="icon-lock" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></g>
        </symbol>
        <symbol id="icon-copy" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="8.5" y="8.5" width="11" height="11.5" rx="2.5" /><path d="M15.5 8.5V6.5A2.5 2.5 0 0 0 13 4H6.5A2.5 2.5 0 0 0 4 6.5V13a2.5 2.5 0 0 0 2.5 2.5h2" /></g>
        </symbol>
        <symbol id="icon-spark" viewBox="0 0 24 24">
          <path d="M12 2.5l2.3 7.2 7.2 2.3-7.2 2.3L12 21.5l-2.3-7.2L2.5 12l7.2-2.3z" fill="currentColor" />
        </symbol>
      </defs>
    </svg>
  );
}
