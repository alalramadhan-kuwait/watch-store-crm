import type { Level } from '../utils/levels';

/* A small watch dial whose ring is the level's metal: bronze, silver, gold,
   and a cut-diamond ring with a sparkle for Sales Legend. */
const RING: Record<Level['metal'], [string, string, string]> = {
  bronze:  ['#E1A26B', '#A8652F', '#6E3F18'],
  silver:  ['#F4F6F8', '#B6BDC6', '#7D8590'],
  gold:    ['#FBE38A', '#D9A520', '#9A6B08'],
  diamond: ['#F2FDFF', '#8BDDF0', '#4A9FC4'],
};

export function LevelBadge({ level, size = 28, title }: { level: Level; size?: number; title?: string }) {
  const [hi, mid, lo] = RING[level.metal];
  const id = `lv-${level.key}`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={title ?? `${level.name} level`} className="shrink-0">
      <title>{title ?? level.name}</title>
      <defs>
        <linearGradient id={`${id}-ring`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={hi} />
          <stop offset="0.55" stopColor={mid} />
          <stop offset="1" stopColor={lo} />
        </linearGradient>
      </defs>
      {/* lugs */}
      <rect x="12" y="0.5" width="8" height="4" rx="1.2" fill={mid} />
      <rect x="12" y="27.5" width="8" height="4" rx="1.2" fill={mid} />
      {/* ring and dial */}
      <circle cx="16" cy="16" r="13" fill={`url(#${id}-ring)`} />
      <circle cx="16" cy="16" r="9.6" fill="#13233A" />
      {[0, 90, 180, 270].map(a => (
        <rect key={a} x="15.4" y="7.4" width="1.2" height="2.4" rx="0.4" fill={hi} transform={`rotate(${a} 16 16)`} />
      ))}
      {/* hands at ten past ten */}
      <line x1="16" y1="16" x2="11.6" y2="12.6" stroke="#F8FAFC" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="16" y1="16" x2="21.2" y2="11.2" stroke="#F8FAFC" strokeWidth="1.1" strokeLinecap="round" />
      <circle cx="16" cy="16" r="1.1" fill={hi} />
      {level.metal === 'diamond' && (
        <path d="M27 1.5 L28 4.5 L31 5.5 L28 6.5 L27 9.5 L26 6.5 L23 5.5 L26 4.5 Z" fill="#FFFFFF" stroke="#4A9FC4" strokeWidth="0.6" />
      )}
    </svg>
  );
}
