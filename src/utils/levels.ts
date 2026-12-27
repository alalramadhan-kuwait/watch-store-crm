/**
 * Monthly levels for the shop staff.
 *
 * Points are counted in the database (staff_points) for each calendar month,
 * Kuwait time, and every month starts from zero:
 *   browsing visitor 1 (at most 10 a day), lost opportunity with a reason 3,
 *   new follow-up 5, follow-up contacted by its call-back date 5,
 *   follow-up that became a sale 10.
 */
export type LevelKey = 'sales' | 'closer' | 'dealmaker' | 'legend';

export interface Level {
  key: LevelKey;
  name: string;
  /** Points needed in a month to reach it. */
  from: number;
  /** The badge's metal. */
  metal: 'bronze' | 'silver' | 'gold' | 'diamond';
}

export const LEVELS: Level[] = [
  { key: 'sales',     name: 'Sales',        from: 0,   metal: 'bronze'  },
  { key: 'closer',    name: 'Closer',       from: 50,  metal: 'silver'  },
  { key: 'dealmaker', name: 'Dealmaker',    from: 120, metal: 'gold'    },
  { key: 'legend',    name: 'Sales Legend', from: 250, metal: 'diamond' },
];

export function levelFor(points: number): { level: Level; next: Level | null; toNext: number | null } {
  let i = 0;
  for (let k = 0; k < LEVELS.length; k++) if (points >= LEVELS[k].from) i = k;
  const next = LEVELS[i + 1] ?? null;
  return { level: LEVELS[i], next, toNext: next ? next.from - points : null };
}
