/**
 * Every request, for both inboxes.
 *
 * There are two inboxes — the owner's in the back office, the store manager's
 * on the shop floor — because a person at a desk and a person on a phone want
 * different screens. They must not want different answers. Before this, leave
 * ran on a two-step chain and attendance corrections on a single status, each
 * app worked out its own idea of what a request meant, and the two disagreed.
 *
 * The rule here is narrow and worth stating: **nothing in this file decides a
 * stage**. The database does, in `v_requests.stage_owner`, and both apps read
 * it. What this file does is read that view, bucket rows into the three tabs
 * from the viewer's point of view, and write a decision back. Everything that
 * needed a join — the manager's name, the attendance actually on record,
 * whether a request changes anything at all — is already a column.
 *
 * Pure rules only — no network, so a test can run them without a Supabase
 * client, the same split as portalRules.ts and portal.ts. Everything that talks
 * to the database lives in requests.ts next door.
 *
 * Mirrored byte-for-byte in timekeeper-online and watch-store-crm. See
 * src/shared/README.md before editing.
 */

/** Which table a request actually lives in. Leave keeps its own. */
export type Source = 'employee_requests' | 'leave_records';

/** Who the request is waiting on. Computed in the database, never here. */
export type StageOwner = 'manager' | 'owner' | 'nobody';

/** Which stage the person looking at the screen is responsible for. */
export type MyStage = 'manager' | 'owner';

/** The three tabs, meaning the same thing in both apps. */
export type Tab = 'action' | 'waiting' | 'done';

export type Verdict = 'Approved' | 'Rejected';

/** One row of v_requests. Field for field, no reshaping. */
export interface RequestRow {
  source: Source;
  id: string;
  kind: string;                       // 'Attendance correction' | 'Leave' | …
  employee_id: string | null;
  employee_name: string | null;
  employee_user_id: string | null;
  outlet: string | null;

  details: string | null;
  reason: string | null;
  attendance_date: string | null;
  attendance_record_id: string | null;
  proposed_clock_in: string | null;
  proposed_clock_out: string | null;
  proposed_from: string | null;
  proposed_until: string | null;
  proposed_shift_start: string | null;
  proposed_shift_end: string | null;

  current_clock_in: string | null;
  current_clock_out: string | null;
  current_shifts: number;
  /** The schedule in force on the date a change is asked for. */
  current_shift_start: string | null;
  current_shift_end: string | null;
  current_working_days: number[] | null;
  changes_nothing: boolean;

  status: string;
  manager_status: string;
  stage_owner: StageOwner;
  hours_pending: number;
  is_overdue: boolean;
  last_reminder_at: string | null;
  reminder_count: number;

  submitted_at: string;
  on_behalf_by: string | null;
  on_behalf_name: string | null;
  first_approver_id: string | null;
  first_approver_name: string | null;
  manager_remarks: string | null;
  manager_decided_by: string | null;
  manager_decided_name: string | null;
  manager_decided_at: string | null;
  final_decided_by: string | null;
  final_decided_name: string | null;
  final_decided_at: string | null;
  withdrawn_at: string | null;
  override_by: string | null;
  override_name: string | null;
  override_at: string | null;
  override_reason: string | null;
  override_stage: string | null;

  /** A Leave change: the leave it moves, as approved now. */
  leave_record_id?: string | null;
  current_leave_start?: string | null;
  current_leave_end?: string | null;
  current_leave_days?: number | null;
  current_leave_type?: string | null;
}

/* ------------------------------------------------------------------ reading */

/**
 * Which stage this viewer is responsible for.
 *
 * An owner gives the final word; everybody else who can approve is somebody's
 * store manager. This is the only place the two roles diverge, which is why the
 * rest of the file takes a stage rather than a role.
 */
export const stageOf = (role: string | null | undefined): MyStage =>
  role === 'admin' ? 'owner' : 'manager';

/**
 * Which tab a request belongs in, from where this person is standing.
 *
 * The same request sits in "Waiting on Manager" for the owner and in "Action
 * Required" for the manager, at the same moment. That is not two states — it is
 * one state, read from two chairs.
 */
export function tabOf(r: Pick<RequestRow, 'stage_owner'>, mine: MyStage): Tab {
  if (r.stage_owner === 'nobody') return 'done';
  return r.stage_owner === mine ? 'action' : 'waiting';
}

/** The tab counts behind the dashboard cards. */
export function counts(rows: RequestRow[], mine: MyStage) {
  let action = 0, waiting = 0, done = 0, overdue = 0;
  for (const r of rows) {
    const t = tabOf(r, mine);
    if (t === 'action') action++; else if (t === 'waiting') waiting++; else done++;
    if (r.is_overdue) overdue++;
  }
  return { action, waiting, done, overdue, total: rows.length };
}

/** "Waiting for Hussein Deeb" / "Your approval required" / "Approved". */
export function standingLine(r: RequestRow, mine: MyStage): string {
  if (r.stage_owner === 'nobody') {
    if (r.status === 'Withdrawn' || r.status === 'Cancelled') return 'Withdrawn by the employee';
    const who = r.final_decided_name ?? r.manager_decided_name;
    return who ? `${r.status} by ${who}` : r.status;
  }
  if (r.stage_owner === mine) return 'Your approval required';
  if (r.stage_owner === 'manager') {
    return r.first_approver_name ? `Waiting for ${r.first_approver_name}` : 'Waiting for the store manager';
  }
  return 'Waiting for the final approval';
}

/** "8h" / "3d" — how long it has been sitting, for the people it is sitting with. */
export function waitedFor(hours: number): string {
  if (hours < 1) return 'just now';
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

/* ------------------------------------------- what the request actually asks */

export interface FieldChange {
  field: string;
  current: string;
  requested: string;
  /** True when this line is not a change, so a screen can grey it out. */
  same: boolean;
}

const hm = (iso: string | null): string | null => (!iso ? null : new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Asia/Kuwait', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)));

/** A pair of shift times, or the honest absence of them. */
const hours = (start: string | null, end: string | null): string =>
  (start && end ? `${start.slice(0, 5)}–${end.slice(0, 5)}` : 'Hours vary');

/**
 * The Current → Requested table, built once for both apps.
 *
 * "Arrived 14:12 / Left unchanged" told an approver nothing: there was no way
 * to tell a missing clock-in from one being moved by an hour. Every line now
 * says what is on the record and what is being asked, and a line that asks for
 * no change says so rather than being silently absent.
 */
export function fieldChanges(r: RequestRow): FieldChange[] {
  if (r.kind === 'Attendance correction') {
    const curIn = hm(r.current_clock_in), curOut = hm(r.current_clock_out);
    const reqIn = hm(r.proposed_clock_in), reqOut = hm(r.proposed_clock_out);
    return [
      {
        field: 'Check-in',
        current: curIn ?? 'Missing',
        requested: reqIn ?? 'No change',
        same: !reqIn || reqIn === curIn,
      },
      {
        field: 'Check-out',
        current: curOut ?? (curIn ? 'Still clocked in' : 'Missing'),
        requested: reqOut ?? 'No change',
        same: !reqOut || reqOut === curOut,
      },
    ];
  }
  /* Leaving early, or finishing the day from home: one line, the time asked
     for against when the day would otherwise end. Approving it closes the day
     at that time, so this is exactly what is being decided. */
  if (r.kind === 'Early leave' || r.kind === 'Finish from home') {
    return [{
      field: r.kind === 'Early leave' ? 'Leaves at' : 'From home until',
      current: '—',
      requested: hm(r.proposed_clock_out) ?? '—',
      same: false,
    }];
  }
  /* New dates for an approved leave: the dates in force against the dates
     asked for. Approving moves the leave; until then the old dates stand. */
  if (r.kind === 'Leave change') {
    const span = (a?: string | null, b?: string | null) => (!a ? '—' : !b || a === b ? a : `${a} to ${b}`);
    const now = span(r.current_leave_start, r.current_leave_end);
    const want = span(r.proposed_from, r.proposed_until);
    return [{
      field: r.current_leave_type ? `${r.current_leave_type} leave` : 'Leave',
      current: now, requested: want, same: now === want,
    }];
  }
  /* Cancelling an approved leave: the leave as it stands, and that it would go. */
  if (r.kind === 'Leave cancellation') {
    const span = !r.current_leave_start ? '—'
      : !r.current_leave_end || r.current_leave_end === r.current_leave_start ? r.current_leave_start
      : `${r.current_leave_start} to ${r.current_leave_end}`;
    return [{
      field: r.current_leave_type ? `${r.current_leave_type} leave` : 'Leave',
      current: span, requested: 'Cancelled', same: false,
    }];
  }
  if (r.kind === 'Schedule change') {
    const now = hours(r.current_shift_start, r.current_shift_end);
    const want = hours(r.proposed_shift_start, r.proposed_shift_end);
    return [
      { field: 'Hours', current: now, requested: want, same: now === want },
      {
        field: 'Dates',
        current: '—',
        requested: r.proposed_until ? `${r.proposed_from} until ${r.proposed_until}` : `from ${r.proposed_from}`,
        same: false,
      },
    ];
  }
  return [];
}

/* ------------------------------------------- the request, said out loud */

/**
 * What is being asked, as a sentence: "Asked to correct clock-out to 18:17".
 * The same words the notification uses (request_headline in the database), so
 * the notice and the screen it opens read as one thing.
 */
export function askLine(r: RequestRow): string {
  const at = hm(r.proposed_clock_out);
  switch (r.kind) {
    case 'Attendance correction': {
      const ends = [r.proposed_clock_in && `clock-in to ${hm(r.proposed_clock_in)}`, at && `clock-out to ${at}`].filter(Boolean);
      return `Asked to correct ${ends.join(' and ') || 'attendance'}`;
    }
    case 'Leave': {
      const type = (r.details ?? '').split(' - ')[0]!.trim();
      if (type === 'WFH') return 'Asked to work from home';
      if (type === 'Work trip') return 'Asked to go on a work trip';
      return !type || type === 'Leave' ? 'Asked to take leave' : `Asked to take ${type.toLowerCase()} leave`;
    }
    case 'Early leave': return at ? `Asked to leave early at ${at}` : 'Asked to leave early';
    case 'Finish from home': return 'Asked to finish the day from home';
    case 'Schedule change': return 'Asked to change working hours';
    case 'Leave change': return 'Asked to change leave dates';
    case 'Leave cancellation': return 'Asked to cancel a leave';
    default: return 'Asked to update HR details';
  }
}

export interface DayEnd {
  /** The time the day would show if approved, or null while nobody has given one. */
  time: string | null;
  /** True when the employee is asking for this time. */
  asked: boolean;
  /** What an asked-for time replaces: a time, or "missing". */
  was: string | null;
}

/** A corrected day as it would stand once approved: both ends, and the hours between them. */
export function dayLine(r: RequestRow): { start: DayEnd; finish: DayEnd; total: string | null } {
  const end = (now: string | null, want: string | null): DayEnd => {
    const asked = !!want && hm(want) !== hm(now);
    return { time: hm(want ?? now), asked, was: asked ? hm(now) ?? 'missing' : null };
  };
  const from = r.proposed_clock_in ?? r.current_clock_in, to = r.proposed_clock_out ?? r.current_clock_out;
  // Whole minutes at each end, so the total always agrees with the two times shown.
  const minute = (iso: string) => Math.floor(Date.parse(iso) / 60_000);
  const mins = from && to ? minute(to) - minute(from) : 0;
  return {
    start: end(r.current_clock_in, r.proposed_clock_in),
    finish: end(r.current_clock_out, r.proposed_clock_out),
    total: mins > 0 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : null,
  };
}

/* ---------------------------------------------------- in their own words */

/** Text the app wrote itself: a date and the asked-for times, "in 09:10", "out 17:25". */
const MACHINE = /^(\d{4}-\d{2}-\d{2}\s*—|(in|out)\s+\d{1,2}:\d{2})/i;
/** A leave row reads "Sick - 2026-10-11 to 2026-10-11", then " - their note" when they wrote one. */
const LEAVE_LINE = /^[A-Za-z ]+ - \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}(?:\s*-\s*([\s\S]*))?$/;

/**
 * What the employee actually wrote, or null when they wrote nothing.
 *
 * A correction is stored as "2026-11-09 — out 17:25: Left 1 hour early", and
 * the Inbox used to show the part before the colon as the reason — the date and
 * times it had just shown in the table — and never the employee's words. Older
 * corrections are the other way round ("Forgot to clock out: out 22:03"), and
 * a lone "." is what people type to get past a required box: that is nothing.
 */
export function requesterWords(r: Pick<RequestRow, 'reason' | 'details'>): string | null {
  const clean = (s: string | null | undefined) => {
    const t = s?.replace(/\s+/g, ' ').trim();
    return t && !/^[.\-–—_\s]*$/.test(t) ? t : null;
  };
  const reason = r.reason?.trim() ?? '';
  const details = r.details?.trim() ?? '';
  const leave = (details || reason).match(LEAVE_LINE);
  if (leave) return clean(leave[1]);
  if (reason && details.startsWith(reason) && details[reason.length] === ':') {
    const rest = details.slice(reason.length + 1).trim();
    if (MACHINE.test(reason)) return clean(rest);
    return MACHINE.test(rest) ? clean(reason) : clean(details);
  }
  if (MACHINE.test(reason) && !details) return null;
  return clean(reason || details);
}

/**
 * The details to save when the employee rewrites their reason: the date and
 * times the app put in front of it stay, only their own words change.
 */
export function withNewWords(details: string | null | undefined, words: string): string {
  const d = details?.trim() ?? '';
  const at = d.indexOf(': ');
  return at > 0 && MACHINE.test(d) ? `${d.slice(0, at)}: ${words.trim()}` : words.trim();
}

/* --------------------------------------------------------------- reminders */

/** How long a nudge has to settle before another one is worth sending. */
export const REMIND_COOLDOWN_HOURS = 4;

export interface ReminderState {
  /** True when a nudge would actually go somewhere. */
  can: boolean;
  /** Why not, when it cannot — shown instead of a dead button. */
  blocked: string | null;
  /** "Last reminder sent: today 09:15", or null if none ever was. */
  lastLine: string | null;
}

/**
 * Whether the person looking at this can usefully chase it.
 *
 * Only worth offering to somebody who is *not* the one holding it up: a button
 * that reminds yourself is a joke at the user's expense. The cooldown is the
 * same four hours the database enforces, checked here only so the screen can
 * explain itself rather than letting the press fail.
 */
export function reminderState(r: RequestRow, mine: MyStage, now = Date.now()): ReminderState {
  const lastLine = r.last_reminder_at ? `Last reminder: ${whenShort(r.last_reminder_at, now)}` : null;
  if (r.stage_owner === 'nobody') return { can: false, blocked: 'Already settled', lastLine };
  if (r.stage_owner === mine) return { can: false, blocked: 'This one is yours', lastLine };
  if (r.last_reminder_at) {
    const since = (now - new Date(r.last_reminder_at).getTime()) / 3600_000;
    if (since < REMIND_COOLDOWN_HOURS) {
      return { can: false, blocked: `Reminded ${waitedFor(since)} ago`, lastLine };
    }
  }
  return { can: true, blocked: null, lastLine };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "today 09:15" / "yesterday 17:40" / "12 Sep". */
export function whenShort(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: 'Asia/Kuwait' });
  const clock = d.toLocaleTimeString('en-GB',
    { timeZone: 'Asia/Kuwait', hour: '2-digit', minute: '2-digit', hour12: false });
  const today = day(new Date(now));
  const yesterday = day(new Date(now - 86_400_000));
  if (day(d) === today) return `today ${clock}`;
  if (day(d) === yesterday) return `yesterday ${clock}`;
  /* Spelled out rather than left to the locale: en-GB renders September as
     "Sept", which is four characters wide in a column of three and reads as a
     typo beside "12 Aug". */
  const [y, m, dd] = day(d).split('-');
  void y;
  return `${dd} ${MONTHS[Number(m) - 1]}`;
}
