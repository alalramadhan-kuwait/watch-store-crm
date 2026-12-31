/**
 * The store manager's approval queue, on the phone he actually carries.
 *
 * Until now his authority existed only in a back-office app on a laptop: he was
 * scoped in the database to both shops and could not see a single request. Every
 * approval waited for somebody to open a different application.
 *
 * What a request means — which stage it is at, who it is waiting on, whether it
 * changes anything — is not decided here. It comes from src/shared/requests,
 * which reads v_requests, which the database computes. This screen and the
 * owner's Inbox render the same answers differently because a phone on a shop
 * floor and a laptop at a desk are different places, not different rules.
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, AlertTriangle, CalendarDays, Clock, FileText, Inbox } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  loadRequests, decide, applyScheduleChange, tabOf, stageOf, standingLine, waitedFor, fieldChanges, requesterWords,
  askLine, dayLine,
  type RequestRow, type MyStage,
} from '../shared/requests';
import { applyCorrection, correctionFromRequest, isApplicable } from '../shared/attendanceCorrection';
import { isReason } from '../shared/portalRules';
import { supabase } from '../lib/supabase';

/** "Wed 30 Dec", as the notification writes it. */
const dayName = (d: string) => new Date(`${d}T12:00:00+03:00`)
  .toLocaleDateString('en-GB', { timeZone: 'Asia/Kuwait', weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');

/** The day, or the days, a request is about. */
function dayOf(r: RequestRow): string {
  if (r.attendance_date) return dayName(r.attendance_date);
  if (r.kind !== 'Leave' || !r.proposed_from) return '';
  const to = r.proposed_until ?? r.proposed_from;
  return to === r.proposed_from ? dayName(to) : `${dayName(r.proposed_from)} to ${dayName(to)}`;
}

const PILL: Record<string, string> = { Approved: 'bg-emerald-50 text-emerald-700', Rejected: 'bg-rose-50 text-rose-700' };

/** Small to look at, still 44px to tap: the extra 4px above and below is invisible. */
const SMALL_BUTTON = `relative inline-flex h-9 items-center justify-center gap-1.5 rounded-lg px-4 text-sm font-semibold
  touch-manipulation after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']`;

type Pane = 'pending' | 'done';

export function TeamRequests() {
  const { role, user } = useAuth();
  const mine: MyStage = stageOf(role);
  const [rows, setRows] = useState<RequestRow[] | null>(null);
  const [pane, setPane] = useState<Pane>('pending');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [remarks, setRemarks] = useState<Record<string, string>>({});

  const [loadErr, setLoadErr] = useState<string | null>(null);

  /* A failed read is not "Nothing waiting": say so, keep whatever was showing. */
  async function reload() {
    const { rows: all, error } = await loadRequests();
    setLoadErr(error);
    setRows((r) => (error ? r ?? [] : all));
  }
  useEffect(() => { reload(); }, []);

  /* Two panes here rather than the owner's three. He does not need "waiting on
     manager" as a category — he IS the manager. What he needs is everything
     still open, with his own first, and everything finished. */
  const { pending, done, mineCount } = useMemo(() => {
    const all = rows ?? [];
    const open = all.filter((r) => r.stage_owner !== 'nobody');
    const needsHim = open.filter((r) => tabOf(r, mine) === 'action');
    return {
      pending: [...needsHim, ...open.filter((r) => tabOf(r, mine) !== 'action')],
      done: all.filter((r) => r.stage_owner === 'nobody'),
      mineCount: needsHim.length,
    };
  }, [rows, mine]);

  /* The final approval moves the record it is about, as the owner's Inbox does.
     This screen used to set the status and stop, so on 7 Oct five clock-outs were
     approved here and the days stayed open: "Approved" beside an unchanged day.
     The record is written first; if that fails, nothing is marked approved. */
  async function act(r: RequestRow, verdict: 'Approved' | 'Rejected') {
    setBusy(r.id); setErr(null);
    const finalStage = mine === 'owner';
    let applied = false;
    if (verdict === 'Approved' && finalStage && r.kind === 'Attendance correction') {
      const c = correctionFromRequest(r);
      if (isApplicable(c)) {
        const problem = await applyCorrection(c);
        if (problem) { setErr(problem); setBusy(null); return; }
        applied = true;
      }
    }
    if (verdict === 'Approved' && finalStage && r.kind === 'Schedule change') {
      const problem = await applyScheduleChange(r);
      if (problem) { setErr(problem); setBusy(null); return; }
    }
    const message = await decide(r, verdict, { stage: mine, remarks: remarks[r.id] });
    if (message) { setErr(message); setBusy(null); return; }
    if (applied) {
      await supabase.from('employee_requests')
        .update({ applied_at: new Date().toISOString(), applied_by: user?.id ?? null })
        .eq('id', r.id);
    }
    await reload(); setBusy(null);
  }

  const shown = pane === 'pending' ? pending : done;

  return (
    <section>
      <div className="flex items-center gap-2 px-1 pb-2">
        <Inbox className="w-4 h-4 text-slate-400" />
        <h2 className="font-semibold text-slate-800">Requests</h2>
        {mineCount > 0 && (
          <span className="ml-auto text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">
            {mineCount} {mineCount === 1 ? 'needs' : 'need'} you
          </span>
        )}
      </div>

      <div className="flex gap-1 pb-3">
        {(['pending', 'done'] as Pane[]).map((p) => (
          <button key={p} type="button" onClick={() => setPane(p)}
            className={`px-3 py-1.5 rounded-xl text-sm font-semibold transition-colors
              ${pane === p ? 'bg-brand-100 text-brand-700' : 'text-slate-500 hover:text-slate-700'}`}>
            {p === 'pending' ? 'Pending' : 'Completed'}
            {p === 'pending' && pending.length > 0 && (
              <span className="ml-1.5 text-xs tabular-nums opacity-70">{pending.length}</span>
            )}
          </button>
        ))}
      </div>

      {err && (
        <p className="mb-3 text-sm text-rose-700 bg-rose-50 border border-rose-100 rounded-xl px-3 py-2">{err}</p>
      )}

      {loadErr && (
        <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm text-rose-700 bg-rose-50 border border-rose-100 rounded-xl px-3 py-2">
          <span>Requests could not be loaded, so this list is not complete: {loadErr}</span>
          <button type="button" onClick={() => { void reload(); }}
            className="min-h-[44px] rounded-xl border border-rose-200 bg-white px-3 font-semibold text-rose-700 active:bg-rose-100">Retry</button>
        </div>
      )}

      {rows === null ? (
        <p className="rounded-2xl border border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500">Loading…</p>
      ) : shown.length === 0 && loadErr ? null : shown.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500">
          {pane === 'pending' ? 'Nothing waiting.' : 'Nothing settled yet.'}
        </p>
      ) : (
        <ul className="space-y-3.5">
          {shown.map((r) => (
            <RequestItem
              key={r.id} r={r} mine={mine} busy={busy === r.id}
              remark={remarks[r.id] ?? ''}
              onRemark={(v) => setRemarks((s) => ({ ...s, [r.id]: v }))}
              onDecide={(v) => act(r, v)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The day as it would stand: clock-in, the hours between, clock-out. The end being asked for is amber. */
function DayLine({ r }: { r: RequestRow }) {
  const { start, finish, total } = dayLine(r);
  const dot = (asked: boolean) => (
    <span className={`w-2.5 h-2.5 rounded-full shrink-0 border-2 ${asked ? 'border-amber-500 bg-white' : 'border-slate-400 bg-slate-400'}`} />
  );
  const bar = (asked: boolean) => <span className={`h-0.5 flex-1 ${asked ? 'bg-amber-300' : 'bg-slate-200'}`} />;
  const label = (word: string, e: typeof start) => (
    <span className={e.asked ? 'font-semibold text-amber-800' : ''}>{word}{e.was && `, was ${e.was}`}</span>
  );
  return (
    <div className="mt-2.5">
      <div className="flex items-center gap-1.5 tabular-nums text-[15px] font-bold text-slate-900">
        {start.time ?? 'Missing'}{dot(start.asked)}{bar(start.asked)}
        <span className="text-[13px]">{total ?? 'No total yet'}</span>
        {bar(finish.asked)}{dot(finish.asked)}{finish.time ?? 'Missing'}
      </div>
      <div className="mt-0.5 flex flex-wrap justify-between gap-x-3 text-xs text-slate-500 tabular-nums">
        {label('Clock-in', start)}{label('Clock-out', finish)}
      </div>
      {r.current_shifts > 1 && (
        <p className="mt-1 text-xs text-slate-500">{r.current_shifts} shifts that day, so the total includes the break.</p>
      )}
    </div>
  );
}

function RequestItem({ r, mine, busy, remark, onRemark, onDecide }: {
  r: RequestRow; mine: MyStage; busy: boolean; remark: string;
  onRemark: (v: string) => void; onDecide: (v: 'Approved' | 'Rejected') => void;
}) {
  const [rejecting, setRejecting] = useState(false);
  const isMine = r.stage_owner === mine;
  const settled = r.stage_owner === 'nobody';
  const words = requesterWords(r);
  const waited = waitedFor(r.hours_pending);
  const isCorrection = r.kind === 'Attendance correction';
  /* Leaving early says its time in the sentence; a correction has its own line. */
  const changes = settled || isCorrection || r.kind === 'Early leave' ? [] : fieldChanges(r);
  const Icon = isCorrection || r.kind === 'Early leave' ? Clock
    : /leave|home/i.test(r.kind) ? CalendarDays : FileText;

  return (
    <li className="flex items-start gap-3 rounded-2xl border border-slate-300 bg-white px-3.5 py-3 shadow-sm">
      <span className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0
                        ${isMine ? 'bg-brand-100 text-brand-700' : 'bg-slate-100 text-slate-500'}`}>
        <Icon className="w-5 h-5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p className="text-base font-bold leading-snug text-slate-900">{r.employee_name ?? 'Someone'}</p>
          {settled
            ? <span className={`shrink-0 text-xs font-semibold px-2 py-0.5 rounded-full ${PILL[r.status] ?? 'bg-slate-100 text-slate-500'}`}>{r.status}</span>
            : r.is_overdue && <span className="shrink-0 text-xs font-semibold px-2 py-0.5 rounded-full bg-rose-50 text-rose-700">Overdue</span>}
        </div>
        <p className="text-[15px] leading-snug text-slate-700">{askLine(r)}</p>
        <p className="mt-0.5 flex items-baseline justify-between gap-2 text-[13px] text-slate-500">
          <span>{dayOf(r)}</span>
          <span className="shrink-0">{waited === 'just now' ? waited : `${waited} ago`}</span>
        </p>

        {!isMine && <p className="mt-1 text-[13px] text-slate-500">{standingLine(r, mine)}</p>}
        {r.on_behalf_name && <p className="mt-1 text-[13px] text-slate-500">Filed by {r.on_behalf_name} on their behalf.</p>}

        {isCorrection && !settled && <DayLine r={r} />}
        {changes.map((c) => (
          <p key={c.field} className="mt-1.5 text-sm text-slate-500 tabular-nums">
            {c.field}: {c.current !== '—' && <>{c.current} → </>}<b className="text-slate-900">{c.requested}</b>
          </p>
        ))}

        <p className="mt-2 text-sm leading-snug text-slate-700">
          {words ? <>“{words}”</> : <span className="text-slate-500">No reason written</span>}
        </p>
        {settled && r.manager_remarks && <p className="mt-1 text-sm text-slate-700">Reply: {r.manager_remarks}</p>}

        {r.changes_nothing && !settled && (
          <p className="mt-2 text-sm text-amber-800 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2 flex gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>This asks for the times already recorded, so approving changes nothing.</span>
          </p>
        )}

        {/* Rejecting takes a second step and a reason: every rejection before
            this reached the employee as the single word "Rejected". */}
        {isMine && rejecting && (
          <label className="mt-2.5 block text-sm font-semibold text-slate-900">
            Tell {(r.employee_name ?? 'them').split(' ')[0]} why
            <textarea id={`dsr-remark-${r.id}`} rows={2} value={remark} onChange={(e) => onRemark(e.target.value)}
              className="mt-1 block w-full text-base font-normal border border-slate-300 rounded-xl px-3 py-2
                         focus:outline-none focus:ring-2 focus:ring-brand-200" />
          </label>
        )}
        {isMine && (
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" disabled={busy}
              onClick={() => { setRejecting(!rejecting); onRemark(''); }}
              className={`${SMALL_BUTTON} border border-slate-300 text-slate-700 active:bg-slate-50 disabled:opacity-50`}>
              {rejecting ? 'Back' : 'Reject'}
            </button>
            {rejecting ? (
              <button type="button" disabled={busy || !isReason(remark)} onClick={() => onDecide('Rejected')}
                className={`${SMALL_BUTTON} bg-rose-700 text-white active:bg-rose-800 disabled:opacity-40`}>
                Reject request
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => onDecide('Approved')}
                className={`${SMALL_BUTTON} bg-emerald-700 text-white active:bg-emerald-800 disabled:opacity-50`}>
                <Check className="w-4 h-4" aria-hidden /> Approve
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
