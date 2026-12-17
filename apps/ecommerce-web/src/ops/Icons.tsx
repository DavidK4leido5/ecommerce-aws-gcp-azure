// Small stroke icons owned by the ops bundle. No icon library or external assets.

import type { ReactNode } from 'react';

interface IconProps {
  className?: string;
}

function Svg({ className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg className={className ?? 'ops-icon'} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

const stroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

export function IconRefresh({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <path d="M20 12a8 8 0 1 1-2.4-5.7" />
        <path d="M20 4.5V10h-5.5" />
      </g>
    </Svg>
  );
}

export function IconArrowLeft({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <path d="M19 12H5" />
        <path d="M11 6l-6 6 6 6" />
      </g>
    </Svg>
  );
}

export function IconLock({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <rect x="5" y="10.5" width="14" height="9.5" rx="2.5" />
        <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
      </g>
    </Svg>
  );
}

export function IconAlert({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <path d="M12 3.8l9.2 16H2.8z" />
        <path d="M12 9.5v4.3" />
        <path d="M12 16.6h.01" />
      </g>
    </Svg>
  );
}

export function IconPause({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g fill="currentColor" stroke="none">
        <rect x="6.5" y="5" width="3.6" height="14" rx="1" />
        <rect x="13.9" y="5" width="3.6" height="14" rx="1" />
      </g>
    </Svg>
  );
}

export function IconPlay({ className }: IconProps) {
  return (
    <Svg className={className}>
      <path d="M7.5 5.4v13.2L19 12z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconGlobe({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <circle cx="12" cy="12" r="8.6" />
        <path d="M3.6 12h16.8" />
        <path d="M12 3.4c2.4 2.4 3.7 5.4 3.7 8.6s-1.3 6.2-3.7 8.6c-2.4-2.4-3.7-5.4-3.7-8.6S9.6 5.8 12 3.4z" />
      </g>
    </Svg>
  );
}

export function IconServer({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <rect x="3.5" y="4" width="17" height="6.4" rx="2" />
        <rect x="3.5" y="13.6" width="17" height="6.4" rx="2" />
        <path d="M7 7.2h.01M7 16.8h.01" strokeWidth="2.6" />
        <path d="M12 7.2h4.5M12 16.8h4.5" />
      </g>
    </Svg>
  );
}

export function IconDatabase({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <ellipse cx="12" cy="5.6" rx="7.5" ry="2.9" />
        <path d="M4.5 5.6v6.3c0 1.6 3.4 2.9 7.5 2.9s7.5-1.3 7.5-2.9V5.6" />
        <path d="M4.5 11.9v6.4c0 1.6 3.4 2.9 7.5 2.9s7.5-1.3 7.5-2.9v-6.4" />
      </g>
    </Svg>
  );
}

export function IconShield({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <path d="M12 3.3l7.4 2.8v5.4c0 4.3-2.8 7.5-7.4 9.2-4.6-1.7-7.4-4.9-7.4-9.2V6.1z" />
        <path d="M8.6 12.1l2.3 2.3 4.5-4.5" />
      </g>
    </Svg>
  );
}

export function IconActivity({ className }: IconProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <path d="M2.8 12.5h4.1l2.2-5.8 4.2 11 2.5-6.1h5.4" />
      </g>
    </Svg>
  );
}

export function IconSpark({ className }: IconProps) {
  return (
    <Svg className={className}>
      <path d="M12 2.4l2.4 7.5 7.5 2.4-7.5 2.4L12 22.2l-2.4-7.5L2.1 12.3l7.5-2.4z" fill="currentColor" />
    </Svg>
  );
}
