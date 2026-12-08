import React, { useId } from 'react';

interface BrandLogoProps {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_MAP = {
  xs: 22,
  sm: 28,
  md: 36,
  lg: 56,
} as const;

/**
 * Kaal Z cute kawaii mochi-kitty mascot emblem with playful golden Z spark.
 * Self-contained inline SVG so it stays razor-sharp in dev mode and file:// standalone HTML.
 */
export function BrandLogo({ size = 'sm', className = '' }: BrandLogoProps) {
  const uid = useId().replace(/:/g, '');
  const px = SIZE_MAP[size];

  return (
    <svg
      width={px}
      height={px}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <defs>
        <linearGradient id={`kz_bg_${uid}`} x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6366F1" />
          <stop offset="52%" stopColor="#8B5CF6" />
          <stop offset="100%" stopColor="#F472B6" />
        </linearGradient>
        <radialGradient id={`kz_glow_${uid}`} cx="0.35" cy="0.28" r="0.7">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`kz_face_${uid}`} x1="32" y1="16" x2="32" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#FFF5F7" />
        </linearGradient>
        <linearGradient id={`kz_gold_${uid}`} x1="44" y1="10" x2="56" y2="23" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FEF08A" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
      </defs>

      {/* Dreamy pastel squircle backdrop */}
      <rect
        x="4"
        y="4"
        width="56"
        height="56"
        rx="18"
        fill={`url(#kz_bg_${uid})`}
      />
      <rect
        x="4"
        y="4"
        width="56"
        height="56"
        rx="18"
        fill={`url(#kz_glow_${uid})`}
        stroke="#FFFFFF"
        strokeOpacity="0.35"
        strokeWidth="1.5"
      />

      {/* Tiny 4-point sparkles */}
      <path
        d="M13 13L14.1 15.9L17 17L14.1 18.1L13 21L11.9 18.1L9 17L11.9 15.9L13 13Z"
        fill="#FEF9C3"
        fillOpacity="0.95"
      />
      <circle cx="13.5" cy="48.5" r="1.6" fill="#FFFFFF" fillOpacity="0.7" />

      {/* Plump kawaii mochi-kitty head + rounded ears */}
      <path
        d="M17.5 31.2C16.7 25.5 17.5 18.4 20.3 17.3C22.4 16.5 25.7 20.1 27.6 22.8C29 22.4 30.5 22.2 32 22.2C33.5 22.2 35 22.4 36.4 22.8C38.3 20.1 41.6 16.5 43.7 17.3C46.5 18.4 47.3 25.5 46.5 31.2C49.1 33.8 50.5 37.1 50.5 40.6C50.5 48.2 42.6 53.2 32 53.2C21.4 53.2 13.5 48.2 13.5 40.6C13.5 37.1 14.9 33.8 17.5 31.2Z"
        fill={`url(#kz_face_${uid})`}
        stroke="#312E81"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />

      {/* Soft coral-pink inner ears */}
      <path
        d="M20.4 28.4C20 25 20.4 21.3 21.6 20.9C22.7 20.5 24.7 22.7 25.7 24.4C23.8 25.2 21.9 26.6 20.4 28.4Z"
        fill="#FDA4AF"
      />
      <path
        d="M43.6 28.4C44 25 43.6 21.3 42.4 20.9C41.3 20.5 39.3 22.7 38.3 24.4C40.2 25.2 42.1 26.6 43.6 28.4Z"
        fill="#FDA4AF"
      />

      {/* Rosy blush cheeks */}
      <ellipse cx="20.4" cy="41.4" rx="3.5" ry="2" fill="#FB7185" fillOpacity="0.48" />
      <ellipse cx="43.6" cy="41.4" rx="3.5" ry="2" fill="#FB7185" fillOpacity="0.48" />

      {/* Big glossy kawaii eyes with crisp catchlights */}
      <ellipse cx="25.2" cy="36.2" rx="2.7" ry="3.2" fill="#1E1B4B" />
      <circle cx="24.3" cy="35" r="1.15" fill="#FFFFFF" />
      <circle cx="26.1" cy="37.4" r="0.5" fill="#FFFFFF" fillOpacity="0.85" />

      <ellipse cx="38.8" cy="36.2" rx="2.7" ry="3.2" fill="#1E1B4B" />
      <circle cx="37.9" cy="35" r="1.15" fill="#FFFFFF" />
      <circle cx="39.7" cy="37.4" r="0.5" fill="#FFFFFF" fillOpacity="0.85" />

      {/* Tiny cute pink button nose */}
      <ellipse cx="32" cy="39.5" rx="1.5" ry="1.05" fill="#FB7185" />

      {/* Sweet little kitty "w" smile */}
      <path
        d="M28.6 41.8C29.4 43.3 31.1 43.3 32 41.7C32.9 43.3 34.6 43.3 35.4 41.8"
        stroke="#312E81"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* Playful golden floating Z charm (Kaal Z signature) */}
      <path
        d="M46.5 10.5H55.5C56.2 10.5 56.6 11.3 56.1 11.9L50.4 18.3H55.3C56 18.3 56.5 18.9 56.5 19.6C56.5 20.3 56 20.8 55.3 20.8H46.5C45.8 20.8 45.4 20 45.9 19.4L51.6 13H46.5C45.8 13 45.3 12.4 45.3 11.8C45.3 11.1 45.8 10.5 46.5 10.5Z"
        fill={`url(#kz_gold_${uid})`}
        stroke="#92400E"
        strokeWidth="0.9"
        strokeLinejoin="round"
      />
    </svg>
  );
}
