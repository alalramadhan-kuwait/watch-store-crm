import assert from 'node:assert/strict';
import {
  sickPayOn, sickStanding, SICK_DAYS_IN_LAW, hoursPerScheduledDay, expectedHours, leaveDays, hoursStanding,
} from '../labourLaw';
import type { Schedule, Weekday } from '../schedule';

let n = 0; const t = (_: string, f: () => void) => { f(); n++; };

const sched = (days: Weekday[], from = '2026-01-01'): Schedule => ({
  employeeId: 'e1', effectiveFrom: from, effectiveTo: null, workingDays: days, shiftStart: null, shiftEnd: null,
});
const office = sched([0, 1, 2, 3, 4]);          // Sunday to Thursday
const shop6 = sched([0, 1, 2, 3, 4, 6]);        // closed Friday
const shop7 = sched([0, 1, 2, 3, 4, 5, 6]);     // open every day, rest rotates

t('Art. 69: the sick-leave tiers fall where the law puts them', () => {
  assert.equal(SICK_DAYS_IN_LAW, 75);
  assert.equal(sickPayOn(15).pay, 1);
  assert.equal(sickPayOn(16).pay, 0.75);
  assert.equal(sickPayOn(25).pay, 0.75);
  assert.equal(sickPayOn(26).pay, 0.5);
  assert.equal(sickPayOn(36).pay, 0.25);
  assert.equal(sickPayOn(46).pay, 0);
  assert.equal(sickPayOn(90).pay, 0);
  const s = sickStanding(18);
  assert.equal(s.fullPayLeft, 0);
  assert.deepEqual(s.tiers.map((x) => x.used), [15, 3, 0, 0, 0]);
  assert.equal(s.next.label, '¾ pay');
});

t('Art. 64: a week owes what the schedule asks, capped at 48', () => {
  assert.equal(hoursPerScheduledDay(office) * 5, 40);
  assert.equal(hoursPerScheduledDay(shop6) * 6, 48);
  assert.equal(Math.round(hoursPerScheduledDay(shop7) * 7), 48, 'open every day still owes 48, not 56');
  // Sun 6 Dec to Sat 12 Dec 2026
  assert.equal(expectedHours([office], '2026-12-06', '2026-12-12'), 40);
  assert.equal(expectedHours([shop6], '2026-12-06', '2026-12-12'), 48);
  assert.equal(Math.round(expectedHours([shop7], '2026-12-06', '2026-12-12') as number), 48);
  assert.equal(expectedHours([], '2026-12-06', '2026-12-12'), null);
});

t('approved leave counts as 8 hours a working day, never on a Friday', () => {
  // a Sunday-to-Saturday week of annual leave
  const week = [{ leave_type: 'Annual', leave_start: '2026-12-06', leave_end: '2026-12-12', approval_status: 'Approved' }];
  assert.equal(leaveDays(week, [office], '2026-12-01', '2026-12-31').length, 5);
  assert.equal(leaveDays(week, [shop6], '2026-12-01', '2026-12-31').length, 6);
  assert.equal(leaveDays(week, [shop7], '2026-12-01', '2026-12-31').length, 6, 'Friday is the rest day');
  const pending = [{ ...week[0], approval_status: 'Pending' }];
  assert.equal(leaveDays(pending, [office], '2026-12-01', '2026-12-31').length, 0);
});

t('sick days past 45 in a year are unpaid and count as nothing', () => {
  const long = [{ leave_type: 'Sick', leave_start: '2026-01-01', leave_end: '2026-04-30', approval_status: 'Approved' }];
  const days = leaveDays(long, [shop6], '2026-01-01', '2026-12-31');
  assert.equal(days[14].pay, 1);
  assert.equal(days[15].pay, 0.75);
  assert.equal(days[45].pay, 0);
  assert.equal(days[45].hours, 0);
  assert.equal(days[44].hours, 8, 'a quarter-pay day is still paid, so it counts');
});

t('expected against worked: leave fills the gap, a day counts once', () => {
  const leave = [{ leave_type: 'Annual', leave_start: '2026-12-08', leave_end: '2026-12-08', approval_status: 'Approved' }];
  const clocked = new Map<string, number | null>([
    ['2026-12-06', 8], ['2026-12-07', 7.5], ['2026-12-08', 2], ['2026-12-09', 8], ['2026-12-10', null],
  ]);
  const h = hoursStanding(clocked, leave, [office], '2026-12-06', '2026-12-12');
  assert.equal(h.expected, 40);
  assert.equal(h.clocked, 23.5, 'the open day counts nothing, the leave day counts as leave');
  assert.equal(h.leave, 8);
  assert.equal(h.worked, 31.5);
  assert.equal(h.difference, -8.5);
  assert.deepEqual(h.leaveByType, { Annual: 1 });
});

console.log(`labour law: ${n} checks passed`);
