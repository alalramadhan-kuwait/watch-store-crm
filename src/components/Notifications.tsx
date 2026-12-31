/**
 * The shop floor's notification centre — the first one it has ever had.
 *
 * The database has been raising notifications for months: a request arriving, a
 * leave decision, an account change. The back office read them; this app did
 * not subscribe at all, so the person who most needed to act on a request — the
 * store manager, holding this phone — found out when somebody told him.
 *
 * The feed itself comes from src/shared/notifications, the same reader the back
 * office uses. What is app-specific is only where a tap lands: a notification is
 * written with the back office's routing, because the trigger that wrote it
 * cannot know which app will open it, so it is translated here.
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, CalendarDays, CheckCheck, Clock, FileText, ListChecks } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { loadMyNotifications, markRead, routeFor, type FeedNotif } from '../shared/notifications';
import { PushCard } from './PushCard';

/**
 * Back-office destinations, translated to this app's.
 *
 * A request notification points an owner at the Inbox; here the same request
 * lives under Team. Anything not listed is shown but not clickable, which is
 * honest — better than a tap that lands on a blank screen.
 */
const WHERE: Record<string, string> = {
  '/inbox': '/team',
  '/me': '/portal',
  '/attendance': '/team',
  '/leave': '/team',
  '/team': '/team',
  // a customer's page is the same address in both apps
  '/crm': '/crm',
  // the shop app's own home, for alerts about the shop itself (e.g. a manual sale the till never saw)
  '/': '/',
};

/** When it arrived. In days rather than a date, so it is never read as the day asked about. */
const ago = (iso: string) => {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
  const days = Math.round(mins / 60 / 24);
  return days <= 60 ? `${days}d ago` : `${Math.round(days / 30)} months ago`;
};

/** Which heading a notice sits under, by when it arrived. */
const kuwaitDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kuwait' });
const groupOf = (iso: string) => {
  const day = kuwaitDate(new Date(iso));
  if (day === kuwaitDate(new Date())) return 'Today';
  return day > kuwaitDate(new Date(Date.now() - 7 * 86400000)) ? 'Last 7 days' : 'Earlier';
};

const PILL: Record<string, string> = {
  Approved: 'bg-emerald-50 text-emerald-700', Rejected: 'bg-rose-50 text-rose-700',
  Withdrawn: 'bg-slate-100 text-slate-500', Cancelled: 'bg-slate-100 text-slate-500',
  Completed: 'bg-slate-100 text-slate-500',
  'Needs you': 'bg-amber-100 text-amber-800', Waiting: 'bg-slate-100 text-slate-600',
};

const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/**
 * A request's notice, split so each part can be read on its own: who, what, which
 * day, and where it stands. The database writes the title as "who: asked to … · day"
 * and the body as the outcome once there is one. Anything else keeps its own
 * title and text.
 */
function partsOf(n: FeedNotif): { name: string; what: string; day: string | null; pill: string | null } {
  const at = n.title.indexOf(': ');
  if (!/^(req|leave)_/.test(n.event_type) || at < 0) return { name: n.title, what: n.body, day: null, pill: null };
  const who = n.title.slice(0, at);
  const [what, day] = n.title.slice(at + 2).split(' · ');
  if (n.event_type.endsWith('_decided')) {
    // the pill already says approved or rejected; a reply is the only thing left worth reading
    return { name: sentence(what), what: n.body.startsWith('Reply:') ? n.body : '', day: day ?? null, pill: who };
  }
  const pill = PILL[n.body] ? n.body
    : n.event_type === 'req_withdrawn' ? 'Withdrawn'
    : n.event_type === 'req_new' || n.event_type === 'leave_new' ? 'Waiting' : 'Needs you';
  return { name: who, what: sentence(what), day: day ?? null, pill };
}

function iconOf(n: FeedNotif) {
  if (/clock-(in|out)|clocked in|leave early/i.test(n.title + n.body)) return Clock;
  if (/leave|work from home|work trip/i.test(n.title)) return CalendarDays;
  if (n.event_type.startsWith('task')) return ListChecks;
  if (/^(req|leave)_/.test(n.event_type)) return FileText;
  return Bell;
}

export function Notifications() {
  const { user, role } = useAuth();
  const navigate = useNavigate();
  const [rows, setRows] = useState<FeedNotif[] | null>(null);

  const load = useCallback(async () => {
    if (!user) { setRows([]); return; }
    setRows(await loadMyNotifications(user.id, role, { shopFloorOnly: true }));
  }, [user, role]);

  useEffect(() => { void load(); }, [load]);

  const unread = (rows ?? []).filter((n) => !n.read);

  async function open(n: FeedNotif) {
    if (user && !n.read) {
      await markRead(user.id, [n.id]);
      setRows((s) => (s ?? []).map((r) => (r.id === n.id ? { ...r, read: true } : r)));
    }
    const to = routeFor(n.url, WHERE);
    if (to) navigate(to);
  }

  async function readAll() {
    if (!user || unread.length === 0) return;
    await markRead(user.id, unread.map((n) => n.id));
    setRows((s) => (s ?? []).map((r) => ({ ...r, read: true })));
  }

  return (
    <div className="p-4 pb-28 space-y-4 max-w-2xl mx-auto">
      <div className="flex items-center gap-2">
        <Bell className="w-5 h-5 text-slate-400" />
        <h1 className="text-lg font-bold text-slate-900">Notifications</h1>
        {unread.length > 0 && (
          <button type="button" onClick={readAll}
            className="ml-auto inline-flex items-center gap-1.5 text-xs font-semibold
                       text-slate-500 px-2.5 py-1.5 rounded-xl active:bg-slate-100 touch-manipulation">
            <CheckCheck className="w-3.5 h-3.5" /> Mark all read
          </button>
        )}
      </div>

      {role !== 'staff' && <PushCard />}

      {rows === null ? (
        <p className="py-10 text-center text-sm text-slate-400">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="py-10 text-center text-sm text-slate-400">Nothing yet.</p>
      ) : (
        <div className="space-y-5">
          {(['Today', 'Last 7 days', 'Earlier'] as const).map((group) => {
            const items = rows.filter((n) => groupOf(n.created_at) === group);
            if (items.length === 0) return null;
            return (
              <section key={group}>
                <h2 className="px-1 mb-2 text-[13px] font-semibold text-slate-500">{group}</h2>
                <ul className="bg-white rounded-2xl border border-slate-100 divide-y divide-slate-100 overflow-hidden">
                  {items.map((n) => {
                    const clickable = !!routeFor(n.url, WHERE);
                    const { name, what, day, pill } = partsOf(n);
                    const Icon = iconOf(n);
                    return (
                      <li key={n.id}>
                        <button
                          type="button" onClick={() => open(n)} disabled={!clickable && n.read}
                          className={`w-full text-left px-4 py-3.5 flex items-start gap-3 touch-manipulation
                                      ${clickable ? 'active:bg-slate-50' : ''}
                                      ${n.read ? '' : 'bg-brand-50/50'}`}>
                          <span className={`relative w-10 h-10 rounded-full flex items-center justify-center shrink-0
                                            ${n.read ? 'bg-slate-100 text-slate-500' : 'bg-brand-100 text-brand-700'}`}>
                            <Icon className="w-5 h-5" aria-hidden />
                            {!n.read && <span className="absolute top-0 right-0 w-2.5 h-2.5 rounded-full bg-brand-600 ring-2 ring-white"><span className="sr-only">New</span></span>}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-start justify-between gap-2">
                              <span className="text-base font-bold leading-snug text-slate-900">{name}</span>
                              {pill && <span className={`shrink-0 text-xs font-semibold px-2 py-0.5 rounded-full ${PILL[pill] ?? PILL.Waiting}`}>{pill}</span>}
                            </span>
                            {what && <span className="block text-[15px] leading-snug text-slate-700">{what}</span>}
                            <span className="mt-0.5 flex items-baseline justify-between gap-2 text-[13px] text-slate-500">
                              <span>{day}</span>
                              <span className="shrink-0">{ago(n.created_at)}</span>
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
