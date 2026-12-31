import assert from 'node:assert/strict';
import {
  tabOf, counts, stageOf, standingLine, waitedFor, fieldChanges, reminderState, whenShort, requesterWords, withNewWords,
  askLine, dayLine,
  REMIND_COOLDOWN_HOURS, type RequestRow,
} from '../requestRules';

let n = 0; const t = (_: string, f: () => void) => { f(); n++; };

const at = (hhmm: string) => `2026-09-17T${hhmm}:00+03:00`;

const row = (p: Partial<RequestRow> = {}): RequestRow => ({
  source: 'employee_requests', id: 'r1', kind: 'Attendance correction',
  employee_id: 'e1', employee_name: 'Ahmed Yasari', employee_user_id: 'u1', outlet: 'Avenues',
  details: 'Forgot to clock out: out 22:03', reason: 'Forgot to clock out',
  attendance_date: '2026-09-17', attendance_record_id: 'a1',
  proposed_clock_in: null, proposed_clock_out: null,
  proposed_from: null, proposed_until: null, proposed_shift_start: null, proposed_shift_end: null,
  current_clock_in: null, current_clock_out: null, current_shifts: 0,
  current_shift_start: null, current_shift_end: null, current_working_days: null,
  changes_nothing: false,
  status: 'Pending', manager_status: 'Pending', stage_owner: 'manager',
  hours_pending: 3, is_overdue: false, last_reminder_at: null, reminder_count: 0,
  submitted_at: at('14:20'), on_behalf_by: null, on_behalf_name: null,
  first_approver_id: 'm1', first_approver_name: 'Hussein Deeb',
  manager_remarks: null,
  manager_decided_by: null, manager_decided_name: null, manager_decided_at: null,
  final_decided_by: null, final_decided_name: null, final_decided_at: null,
  withdrawn_at: null,
  override_by: null, override_name: null, override_at: null, override_reason: null, override_stage: null,
  ...p,
});

t('one request, two chairs: the same row is Action for one and Waiting for the other', () => {
  const waitingOnHussein = row({ stage_owner: 'manager' });
  assert.equal(tabOf(waitingOnHussein, 'manager'), 'action', 'Hussein must act');
  assert.equal(tabOf(waitingOnHussein, 'owner'), 'waiting', 'the owner watches');

  const waitingOnOwner = row({ stage_owner: 'owner', manager_status: 'Approved' });
  assert.equal(tabOf(waitingOnOwner, 'owner'), 'action');
  assert.equal(tabOf(waitingOnOwner, 'manager'), 'waiting');
});

t('a settled request is done for everybody', () => {
  const r = row({ stage_owner: 'nobody', status: 'Approved' });
  assert.equal(tabOf(r, 'owner'), 'done');
  assert.equal(tabOf(r, 'manager'), 'done');
});

t('the owner is the only one who gives the final word', () => {
  assert.equal(stageOf('admin'), 'owner');
  assert.equal(stageOf('manager'), 'manager');
  assert.equal(stageOf('hr'), 'manager', 'HR is not the final approver');
  assert.equal(stageOf(null), 'manager');
});

t('the dashboard cards count what each tab holds', () => {
  const rows = [
    row({ id: '1', stage_owner: 'manager' }),
    row({ id: '2', stage_owner: 'manager', is_overdue: true }),
    row({ id: '3', stage_owner: 'owner' }),
    row({ id: '4', stage_owner: 'nobody', status: 'Approved' }),
  ];
  const owner = counts(rows, 'owner');
  assert.deepEqual([owner.action, owner.waiting, owner.done, owner.overdue], [1, 2, 1, 1]);

  const mgr = counts(rows, 'manager');
  assert.deepEqual([mgr.action, mgr.waiting, mgr.done], [2, 1, 1],
    'the same four rows, counted from the shop floor');
});

t('the standing line names the person it is waiting on', () => {
  assert.equal(standingLine(row({ stage_owner: 'manager' }), 'owner'), 'Waiting for Hussein Deeb');
  assert.equal(standingLine(row({ stage_owner: 'manager' }), 'manager'), 'Your approval required');
  assert.equal(
    standingLine(row({ stage_owner: 'nobody', status: 'Approved', final_decided_name: 'Ali' }), 'owner'),
    'Approved by Ali');
  assert.equal(
    standingLine(row({ stage_owner: 'nobody', status: 'Withdrawn' }), 'owner'),
    'Withdrawn by the employee');
});

t('a manager with no scope set still gets a sentence', () => {
  assert.equal(
    standingLine(row({ stage_owner: 'manager', first_approver_name: null }), 'owner'),
    'Waiting for the store manager');
});

t('how long it has waited reads in hours, then days', () => {
  assert.equal(waitedFor(0.4), 'just now');
  assert.equal(waitedFor(8), '8h');
  assert.equal(waitedFor(47), '47h');
  assert.equal(waitedFor(72), '3d');
});

t('a missing check-in is not the same as one being moved', () => {
  const missing = fieldChanges(row({ current_clock_in: null, proposed_clock_in: at('14:12') }));
  assert.deepEqual(
    [missing[0].current, missing[0].requested, missing[0].same],
    ['Missing', '14:12', false]);

  const moved = fieldChanges(row({ current_clock_in: at('13:00'), proposed_clock_in: at('14:12') }));
  assert.deepEqual([moved[0].current, moved[0].requested, moved[0].same], ['13:00', '14:12', false]);
});

t('leaving early or finishing from home shows the time asked for, and the words come through', () => {
  const early = fieldChanges(row({ kind: 'Early leave', proposed_clock_out: at('14:30') }));
  assert.deepEqual([early.length, early[0].field, early[0].requested, early[0].same], [1, 'Leaves at', '14:30', false]);
  const home = fieldChanges(row({ kind: 'Finish from home', proposed_clock_out: at('16:00') }));
  assert.deepEqual([home[0].field, home[0].requested], ['From home until', '16:00']);
  const details = '2026-12-17 — leave 14:30 (1h 30m before 16:00): My work for today is done';
  assert.equal(requesterWords({ reason: details.slice(0, details.indexOf(': ')), details }), 'My work for today is done');
});

t('a change to an approved leave shows the dates in force against the dates asked for', () => {
  const c = fieldChanges(row({ kind: 'Leave change', current_leave_type: 'Annual',
    current_leave_start: '2027-01-12', current_leave_end: '2027-01-27',
    proposed_from: '2027-01-11', proposed_until: '2027-01-28' }));
  assert.deepEqual([c.length, c[0].field, c[0].current, c[0].requested, c[0].same],
    [1, 'Annual leave', '2027-01-12 to 2027-01-27', '2027-01-11 to 2027-01-28', false]);
  const one = fieldChanges(row({ kind: 'Leave change', current_leave_start: '2027-01-12', current_leave_end: '2027-01-12',
    proposed_from: '2027-01-13', proposed_until: '2027-01-13' }));
  assert.deepEqual([one[0].field, one[0].current, one[0].requested], ['Leave', '2027-01-12', '2027-01-13']);
});

t('cancelling an approved leave shows the leave and that it would be cancelled', () => {
  const c = fieldChanges(row({ kind: 'Leave cancellation', current_leave_type: 'Sick',
    current_leave_start: '2027-01-12', current_leave_end: '2027-01-14' }));
  assert.deepEqual([c.length, c[0].field, c[0].current, c[0].requested, c[0].same],
    [1, 'Sick leave', '2027-01-12 to 2027-01-14', 'Cancelled', false]);
});

t('a line nobody asked to change says so, instead of vanishing', () => {
  const c = fieldChanges(row({ current_clock_in: at('14:12'), current_clock_out: at('22:03') }));
  assert.equal(c[1].current, '22:03');
  assert.equal(c[1].requested, 'No change');
  assert.ok(c[1].same);
});

t('an open shift reads as still clocked in, not as missing', () => {
  const c = fieldChanges(row({ current_clock_in: at('14:12'), current_clock_out: null }));
  assert.equal(c[1].current, 'Still clocked in');
});

t('asking for the time already recorded is marked as no change at all', () => {
  // the real 17 September request: the form pre-filled the arrival, he only
  // wanted the leaving time, and what he sent moved nothing
  const c = fieldChanges(row({
    current_clock_in: at('14:12'), current_clock_out: at('22:00'),
    proposed_clock_in: at('14:12'), proposed_clock_out: null,
  }));
  assert.ok(c[0].same, 'the arrival he "asked for" is the arrival on record');
  assert.ok(c[1].same, 'and he asked for nothing else');
});

t('leave carries no field table; its dates are the request', () => {
  assert.deepEqual(fieldChanges(row({ kind: 'Leave' })), []);
});

t('a schedule change compares the hours somebody is on against the ones they want', () => {
  // the Avenues case: hours vary today, a fixed evening shift asked for
  const c = fieldChanges(row({
    kind: 'Schedule change', proposed_from: '2026-09-20', proposed_until: '2026-09-27',
    current_shift_start: null, current_shift_end: null,
    proposed_shift_start: '14:00:00', proposed_shift_end: '22:00:00',
  }));
  assert.equal(c[0].current, 'Hours vary');
  assert.equal(c[0].requested, '14:00–22:00');
  assert.ok(!c[0].same);
  assert.equal(c[1].requested, '2026-09-20 until 2026-09-27');

  // and asking for what they are already on is marked as no change
  const noop = fieldChanges(row({
    kind: 'Schedule change', proposed_from: '2026-09-20',
    current_shift_start: '10:00:00', current_shift_end: '18:00:00',
    proposed_shift_start: '10:00:00', proposed_shift_end: '18:00:00',
  }));
  assert.ok(noop[0].same);
});

t('you cannot remind yourself, and you cannot remind twice in an hour', () => {
  const now = Date.parse('2026-09-18T12:00:00+03:00');
  const waitingOnHussein = row({ stage_owner: 'manager' });

  const asOwner = reminderState(waitingOnHussein, 'owner', now);
  assert.ok(asOwner.can, 'the owner may chase the manager');
  assert.equal(asOwner.lastLine, null, 'nothing sent yet');

  const asHussein = reminderState(waitingOnHussein, 'manager', now);
  assert.ok(!asHussein.can);
  assert.equal(asHussein.blocked, 'This one is yours');

  const settled = reminderState(row({ stage_owner: 'nobody', status: 'Approved' }), 'owner', now);
  assert.ok(!settled.can);
  assert.equal(settled.blocked, 'Already settled');
});

t('a fresh reminder blocks another, an old one does not', () => {
  const now = Date.parse('2026-09-18T12:00:00+03:00');
  const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();

  const justNudged = reminderState(
    row({ stage_owner: 'manager', last_reminder_at: hoursAgo(1) }), 'owner', now);
  assert.ok(!justNudged.can);
  assert.match(justNudged.blocked as string, /Reminded/);
  assert.ok(justNudged.lastLine?.startsWith('Last reminder:'));

  const stale = reminderState(
    row({ stage_owner: 'manager', last_reminder_at: hoursAgo(REMIND_COOLDOWN_HOURS + 1) }), 'owner', now);
  assert.ok(stale.can, 'past the cooldown it may go again');
});

t('a reminder time reads as today, yesterday, then a date', () => {
  const now = Date.parse('2026-09-18T12:00:00+03:00');
  assert.equal(whenShort('2026-09-18T09:15:00+03:00', now), 'today 09:15');
  assert.equal(whenShort('2026-09-17T17:40:00+03:00', now), 'yesterday 17:40');
  assert.equal(whenShort('2026-09-12T08:00:00+03:00', now), '12 Sep');
});

t('the reason is what the employee wrote, not the times the app wrote', () => {
  assert.equal(requesterWords({ reason: '2026-11-09 — out 17:25', details: '2026-11-09 — out 17:25: Left 1 hour  early not feeling well' }),
    'Left 1 hour early not feeling well');
  assert.equal(requesterWords({ reason: 'Forgot to clock out', details: 'Forgot to clock out: out 22:03' }), 'Forgot to clock out');
  assert.equal(requesterWords({ reason: '2026-10-17 — out 19:05', details: '2026-10-17 — out 19:05: .' }), null);
  assert.equal(requesterWords({ reason: 'Sick - 2026-11-10 to 2026-11-10', details: 'Sick - 2026-11-10 to 2026-11-10' }), null);
  assert.equal(requesterWords({ reason: 'Sick - 2026-10-11 to 2026-10-11 - Food poisoning ', details: null }), 'Food poisoning');
  assert.equal(requesterWords({ reason: 'New phone number', details: null }), 'New phone number');
});

t('rewriting the reason keeps the date and times the app wrote', () => {
  assert.equal(withNewWords('2026-11-09 — out 17:25: .', ' Forgot, left at 17:25 '), '2026-11-09 — out 17:25: Forgot, left at 17:25');
  assert.equal(withNewWords('New phone number', 'New address: Salmiya'), 'New address: Salmiya');
  assert.equal(withNewWords(null, 'Hello'), 'Hello');
});

t('a request reads as a sentence, in the words of its notification', () => {
  const none = { proposed_clock_in: null, proposed_clock_out: null };
  assert.equal(askLine(row({ ...none, proposed_clock_out: at('18:17') })), 'Asked to correct clock-out to 18:17');
  assert.equal(askLine(row({ proposed_clock_in: at('10:00'), proposed_clock_out: at('18:17') })), 'Asked to correct clock-in to 10:00 and clock-out to 18:17');
  assert.equal(askLine(row({ ...none, kind: 'Leave', details: 'Annual - 2027-01-10 to 2027-01-13 - Family trip' })), 'Asked to take annual leave');
  assert.equal(askLine(row({ ...none, kind: 'Leave', details: 'WFH - 2027-01-10 to 2027-01-10' })), 'Asked to work from home');
  assert.equal(askLine(row({ kind: 'Early leave', proposed_clock_out: at('17:00') })), 'Asked to leave early at 17:00');
  assert.equal(askLine(row({ ...none, kind: 'HR update' })), 'Asked to update HR details');
});

t('a corrected day shows both ends and the hours it would come to', () => {
  const missing = dayLine(row({ current_clock_in: at('10:07'), current_clock_out: null, proposed_clock_in: null, proposed_clock_out: at('18:17') }));
  assert.deepEqual(missing, { start: { time: '10:07', asked: false, was: null }, finish: { time: '18:17', asked: true, was: 'missing' }, total: '8h 10m' });
  const moved = dayLine(row({ current_clock_in: at('10:45'), current_clock_out: at('18:30'), proposed_clock_in: at('10:00'), proposed_clock_out: at('18:30') }));
  assert.deepEqual(moved.start, { time: '10:00', asked: true, was: '10:45' });
  assert.equal(moved.finish.asked, false, 'a time equal to the record is not a change');
  assert.equal(moved.total, '8h 30m');
  // The clock records seconds; the total must still agree with the times on screen.
  assert.equal(dayLine(row({ current_clock_in: '2026-09-17T10:07:50+03:00', current_clock_out: null, proposed_clock_in: null, proposed_clock_out: at('18:17') })).total, '8h 10m');
  assert.equal(dayLine(row({ current_clock_in: null, current_clock_out: null, proposed_clock_in: at('10:00'), proposed_clock_out: null })).total, null, 'no guess while an end is missing');
});

console.log(`${n} request checks passed`);
