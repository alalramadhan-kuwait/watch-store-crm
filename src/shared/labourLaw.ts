/**
 * Working hours and leave, as Kuwait Labour Law No. 6 of 2010 (private sector)
 * frames them.
 *
 * Taken from public summaries of the law, not the official Arabic text. Check
 * with a lawyer before relying on it for pay.
 *
 *  - Art. 64: at most 48 hours a week, 8 a day. That is a ceiling, not a quota.
 *    What somebody owes is what their schedule asks for, capped at 48.
 *  - Art. 66: Friday is the weekly rest day.
 *  - Art. 69: sick leave a year, with a medical certificate: 15 days full pay,
 *    10 at three quarters, 10 at half, 10 at a quarter, then 30 unpaid.
 *
 * The company's rules on top of the law, as the owner set them:
 *  - Expected hours follow the schedule. Head office works Sunday to Thursday,
 *    so 5 × 8 = 40 a week. A shop works 6 days, so 48. A shop schedule open all
 *    seven days with rotating rest still owes 48: it is spread over the seven.
 *  - Approved paid leave counts as worked, 8 hours a working day. So do paid
 *    sick days (any of the four paid tiers), work trips and work from home.
 *    Unpaid sick days count as nothing.
 *  - A day with a clock-in and no clock-out is unknown, not 8 hours. It is a
 *    correction to make.
 *
 * Not handled: Ramadan hours (Art. 64 says 36 a week), public holidays
 * (Art. 67), and overtime pay (Art. 66). Sick leave is counted per calendar
 * year, the year a leave starts in, the same as annual leave here.
 *
 * Mirrored byte-for-byte in timekeeper-online and watch-store-crm. See
 * src/shared/README.md before editing.
 */
import { scheduleOn, weekdayOf, type Schedule } from './schedule';

/** Art. 64: the daily ceiling, and what a working day of leave counts as. */
export const DAY_HOURS = 8;
/** Art. 64: the weekly ceiling. */
export const WEEK_MAX_HOURS = 48;
/** Art. 66: Friday. */
export const REST_DAY = 5;

/* ── sick leave, Art. 69 ─────────────────────────────────────────────────── */

export interface SickTier {
  /** How much of the day's pay: 1, 0.75, 0.5, 0.25, 0. */
  pay: number;
  days: number;
  label: string;
}

export const SICK_TIERS: readonly SickTier[] = [
  { pay: 1, days: 15, label: 'Full pay' },
  { pay: 0.75, days: 10, label: '¾ pay' },
  { pay: 0.5, days: 10, label: '½ pay' },
  { pay: 0.25, days: 10, label: '¼ pay' },
  { pay: 0, days: 30, label: 'Unpaid' },
];

/** 75 days in all; past that the law says nothing more, so it stays unpaid. */
export const SICK_DAYS_IN_LAW = SICK_TIERS.reduce((t, s) => t + s.days, 0);

/** The pay of the nth sick day of the year (1-based). */
export function sickPayOn(nth: number): SickTier {
  let seen = 0;
  for (const tier of SICK_TIERS) {
    seen += tier.days;
    if (nth <= seen) return tier;
  }
  return SICK_TIERS[SICK_TIERS.length - 1];
}

export interface SickStanding {
  /** Sick days used this year. */
  used: number;
  /** Each tier, with what has been used of it and what is left. */
  tiers: { label: string; pay: number; days: number; used: number; left: number }[];
  /** The tier the next sick day would fall in. */
  next: SickTier;
  /** Full-pay days still left this year. */
  fullPayLeft: number;
}

/** Where somebody stands on sick leave, from the days used this year. */
export function sickStanding(used: number): SickStanding {
  let rest = Math.max(0, used);
  const tiers = SICK_TIERS.map((t) => {
    const u = Math.min(t.days, rest);
    rest -= u;
    return { label: t.label, pay: t.pay, days: t.days, used: u, left: t.days - u };
  });
  return { used: Math.max(0, used), tiers, next: sickPayOn(Math.max(0, used) + 1), fullPayLeft: tiers[0].left };
}

/* ── expected hours, Art. 64 ─────────────────────────────────────────────── */

/**
 * What one scheduled day owes. Eight hours, unless the schedule works more than
 * six days a week: then the week's 48 is spread over them, so a shop open every
 * day still owes 48 a week, not 56.
 */
export function hoursPerScheduledDay(s: Schedule): number {
  const n = s.workingDays.length;
  if (!n) return 0;
  return Math.min(DAY_HOURS, WEEK_MAX_HOURS / n);
}

const nextDay = (d: string): string => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};

/** Every yyyy-mm-dd from one date to another, inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = nextDay(d)) out.push(d);
  return out;
}

/**
 * Hours somebody was expected to work over a stretch of days, from the schedule
 * in force on each date. Null when no schedule covers any of it: then nobody
 * can say what they owed.
 */
export function expectedHours(schedules: Schedule[], from: string, to: string): number | null {
  let total = 0;
  let known = false;
  for (const d of datesBetween(from, to)) {
    const s = scheduleOn(schedules, d);
    if (!s) continue;
    known = true;
    if (s.workingDays.includes(weekdayOf(d))) total += hoursPerScheduledDay(s);
  }
  return known ? total : null;
}

/* ── leave counted as worked ─────────────────────────────────────────────── */

export interface LeaveLike {
  leave_type?: string | null;
  leave_start: string;
  leave_end: string;
  approval_status: string;
}

/** Leave that is paid, or is work done somewhere else: it counts as worked. */
export const COUNTS_AS_WORKED = ['Annual', 'Sick', 'WFH', 'Work trip'] as const;

export interface LeaveDay {
  date: string;
  type: string;
  /** Share of the day's pay. Below 1 only for sick days past the first 15. */
  pay: number;
  /** Hours it counts as worked: 8, or 0 for an unpaid sick day. */
  hours: number;
}

/**
 * Each day of approved leave that falls on a scheduled working day (never a
 * Friday), with the hours it counts as worked. Sick days are numbered through
 * the calendar year, from every approved sick leave passed in, so a day knows
 * which tier of Art. 69 it falls in. Pass the whole year's leave to get that
 * right; only days between `from` and `to` are returned.
 */
export function leaveDays(
  leaves: LeaveLike[], schedules: Schedule[], from: string, to: string,
): LeaveDay[] {
  const approved = leaves
    .filter((l) => l.approval_status === 'Approved')
    .map((l) => ({ ...l, type: l.leave_type || 'Annual' }))
    .filter((l) => (COUNTS_AS_WORKED as readonly string[]).includes(l.type))
    .sort((a, b) => a.leave_start.localeCompare(b.leave_start));

  const worksOn = (d: string) => {
    if (weekdayOf(d) === REST_DAY) return false;
    const s = scheduleOn(schedules, d);
    return s ? s.workingDays.includes(weekdayOf(d)) : true;
  };

  const out: LeaveDay[] = [];
  const seen = new Set<string>();
  const sickCount = new Map<string, number>(); // year -> sick days so far
  for (const l of approved) {
    const year = l.leave_start.slice(0, 4);
    for (const d of datesBetween(l.leave_start, l.leave_end)) {
      if (!worksOn(d) || seen.has(d)) continue;
      seen.add(d);
      let pay = 1;
      if (l.type === 'Sick') {
        const nth = (sickCount.get(year) ?? 0) + 1;
        sickCount.set(year, nth);
        pay = sickPayOn(nth).pay;
      }
      if (d >= from && d <= to) out.push({ date: d, type: l.type, pay, hours: pay > 0 ? DAY_HOURS : 0 });
    }
  }
  return out;
}

export interface HoursStanding {
  /** What the schedule asked for, or null when there is no schedule. */
  expected: number | null;
  /** Hours clocked on days that were not leave. */
  clocked: number;
  /** Hours credited for leave that counts as worked. */
  leave: number;
  /** Clocked plus leave. */
  worked: number;
  /** worked − expected: negative is short. Null without a schedule. */
  difference: number | null;
  /** Leave days credited, by type. */
  leaveByType: Record<string, number>;
}

/**
 * Expected against worked over a period, leave included. `clockedByDay` holds
 * each Kuwait day's clocked hours (null for a day that cannot be counted, such
 * as one never clocked out); a day that was also leave counts once, at the
 * larger of the two.
 */
export function hoursStanding(
  clockedByDay: Map<string, number | null>,
  leaves: LeaveLike[], schedules: Schedule[], from: string, to: string,
): HoursStanding {
  const ld = leaveDays(leaves, schedules, from, to);
  const leaveOn = new Map(ld.map((d) => [d.date, d]));
  let clocked = 0;
  let leave = 0;
  for (const [d, h] of clockedByDay) {
    if (d < from || d > to) continue;
    const l = leaveOn.get(d);
    if (l && l.hours >= (h ?? 0)) continue;
    clocked += h ?? 0;
    if (l) leaveOn.delete(d);
  }
  const leaveByType: Record<string, number> = {};
  for (const d of leaveOn.values()) {
    leave += d.hours;
    leaveByType[d.type] = (leaveByType[d.type] ?? 0) + 1;
  }
  const expected = expectedHours(schedules, from, to);
  const worked = clocked + leave;
  return { expected, clocked, leave, worked, difference: expected === null ? null : worked - expected, leaveByType };
}
