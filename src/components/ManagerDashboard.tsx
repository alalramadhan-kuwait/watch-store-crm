import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { format, startOfMonth, endOfMonth, addMonths, subMonths, eachDayOfInterval, isFriday } from 'date-fns';
import { FileText, ChevronLeft, ChevronRight, Clock, CalendarDays, LayoutGrid, List, MessageCircle, Phone } from 'lucide-react';
import { NavLink } from 'react-router-dom';
import { activeChannels, channelLine } from '../utils/channels';
import { getCasesForRange, getEffectiveItems, getTeamAttendance, getTeamLeave, getStoreSales, getTeamWeekContacts, syncedLabel, visitorsOnDay, type StoreSales, type WeekContacts } from '../db';
import type { AttendanceDay, LeaveDay } from '../db';
import { formatKD, formatKDCompact } from '../utils/formatKD';
import { CaseTypeBadge } from './shared/Badge';
import { Modal } from './shared/Modal';
import type { Case } from '../types';

export function ManagerDashboard() {

  return (
    <div className="px-4 pt-6 pb-32 max-w-5xl mx-auto lg:max-w-none lg:px-8">
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-slate-900">Manager Dashboard</h1>
          <p className="text-slate-500 text-sm mt-0.5">{format(new Date(), 'EEEE, d MMMM yyyy')}</p>
        </div>
        <NavLink
          to="/reports"
          className="shrink-0 min-h-[44px] flex items-center gap-1.5 px-3 border border-slate-300 bg-white text-slate-700 rounded-xl text-sm font-semibold active:bg-slate-100"
        >
          <FileText className="w-4 h-4" /> Reports
        </NavLink>
      </div>

      <MonthView />
    </div>
  );
}

interface DrillDown { title: string; cases: Case[]; }


export interface AttendanceSummary {
  days: number;        // days actually worked
  hours: number;       // total clocked hours; open shifts contribute nothing
  late: number;
  openShifts: number;  // clocked in and never out — hours are understated by these
  leaveDays: number;
  shifts: number;      // clock-ins; more than one a day means a split shift
}

/** Roll a month of attendance up per roster name. */
function summariseAttendance(rows: AttendanceDay[], leave: LeaveDay[], monthStart: string, monthEnd: string) {
  const out: Record<string, AttendanceSummary> = {};
  const blank = (): AttendanceSummary => ({ days: 0, hours: 0, late: 0, openShifts: 0, leaveDays: 0, shifts: 0 });
  // A day can hold several shifts — a morning and an evening — so days are
  // counted per date and only the clock-in that opened the date can be late.
  const seenDays = new Map<string, AttendanceDay>();   // "roster|date" -> earliest row
  for (const r of rows) {
    const a = (out[r.rosterName] ??= blank());
    a.shifts++;
    if (r.hours === null) a.openShifts++; else a.hours += r.hours;
    const key = `${r.rosterName}|${r.date}`;
    const first = seenDays.get(key);
    if (!first) {
      a.days++;
      seenDays.set(key, r);
    } else if (r.clockIn && first.clockIn && r.clockIn < first.clockIn) {
      seenDays.set(key, r);
    }
  }
  for (const r of seenDays.values()) {
    if (r.isLate && !r.justified) out[r.rosterName].late++;
  }
  for (const l of leave) {
    const a = (out[l.rosterName] ??= blank());
    // only the part of the leave that falls inside this month, Fridays excluded
    for (const d of eachDayOfInterval({ start: new Date(l.start + 'T12:00:00'), end: new Date(l.end + 'T12:00:00') })) {
      const iso = format(d, 'yyyy-MM-dd');
      if (iso >= monthStart && iso <= monthEnd && !isFriday(d)) a.leaveDays++;
    }
  }
  return out;
}

/**
 * Per-person KPIs for a set of cases — the same shape whether the range is one
 * day or one month, so the manager reads his team the same way in both views.
 */
function buildTeam(cases: Case[], ls?: StoreSales | null, contacts: WeekContacts[] = []) {
  // formula the daily PDF prints, so the manager and the report agree. It is
  // deliberately not sales ÷ every case: browsing visits are footfall, not a
  // chance that was lost.
  const today = format(new Date(), 'yyyy-MM-dd');
  type Person = {
    name: string; sales: number; kd: number; lost: number; browsing: number;
    openFU: number; overdueFU: number; outlets: Set<string>;
    brands: Record<string, number>;
    /* What they logged, as opposed to what the till rang up: every entry,
       the customer conversations among them, and how many of those kept a
       phone number. */
    entries: number; interested: number; talks: number; withNumber: number;
    /* WhatsApp messages opened from the app, and to how many customers. */
    whatsapp: number; messaged: number;
  };
  const staffMap: Record<string, Person> = {};
  const blank = (name: string): Person => ({
    name, sales: 0, kd: 0, lost: 0, browsing: 0, openFU: 0, overdueFU: 0,
    outlets: new Set<string>(), brands: {},
    entries: 0, interested: 0, talks: 0, withNumber: 0, whatsapp: 0, messaged: 0,
  });
  for (const c of cases) {
    const p = (staffMap[c.staff] ??= blank(c.staff));
    if (c.outlet) p.outlets.add(c.outlet);
    p.entries++;
    if (c.caseType !== 'No Interaction') {
      p.talks++;
      // A masked contact is still a number they took; the viewer just may not read it.
      if (c.contact || c.contactMasked || c.customerId) p.withNumber++;
    }
    if (c.caseType === 'Follow-up') p.interested++;
    if (c.caseType === 'Sale') {
      p.sales++;
      p.kd += c.amountKD || 0;
      for (const item of getEffectiveItems(c)) {
        const b = item.brand || 'Unknown';
        p.brands[b] = (p.brands[b] || 0) + (item.amountKD || 0);
      }
    } else if (c.caseType === 'Lost Sale') {
      p.lost++;
    } else if (c.caseType === 'No Interaction') {
      p.browsing += c.visitorCount ?? 1;
    } else if (c.caseType === 'Follow-up' && c.status === 'Open') {
      p.openFU++;
      if (c.promisedCallback && c.promisedCallback < today) p.overdueFU++;
    }
  }
  /* Sales and takings are Lightspeed's, credited to whoever rang them up. Anyone who
     sold but logged no visits (the online and WhatsApp desk) still appears. */
  if (ls) {
    for (const p of Object.values(staffMap)) { p.sales = 0; p.kd = 0; }
    for (const p of ls.byPerson) {
      const row = (staffMap[p.name] ??= blank(p.name));
      row.sales = p.count; row.kd = p.kd;
    }
  }
  /* Only people who did something this month: a target alone is not activity. */
  for (const w of contacts) {
    if (w.messages === 0) continue;
    const row = (staffMap[w.staffName] ??= blank(w.staffName));
    row.whatsapp = w.messages; row.messaged = w.customers;
  }
  return Object.values(staffMap)
    .map((d) => {
      const decided = d.sales + d.lost;
      const topBrand = Object.entries(d.brands).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
      return {
        ...d,
        outletList: [...d.outlets].sort(),
        topBrand,
        cases: d.sales + d.lost + d.openFU + d.browsing,
        followupsOwed: d.openFU,
        conv: decided > 0 ? Math.round((d.sales / decided) * 100) : 0,
        avg: d.sales > 0 ? d.kd / d.sales : 0,
      };
    })
    .sort((a, b) => b.kd - a.kd);
}

export type TeamMember = ReturnType<typeof buildTeam>[number];



function MonthView() {
  // One whole month at a time, navigated back and forward. A shop is run and
  // paid by the month, so that is the unit the manager compares.
  const [month, setMonth] = useState(() => startOfMonth(new Date()));
  const rangeStart = format(month, 'yyyy-MM-dd');
  const rangeEnd = format(endOfMonth(month), 'yyyy-MM-dd');
  const isThisMonth = format(month, 'yyyy-MM') === format(new Date(), 'yyyy-MM');
  const [cases, setCases] = useState<Case[]>([]);
  const [ls, setLs] = useState<StoreSales | null>(null);
  const [contacts, setContacts] = useState<WeekContacts[]>([]);
  const [drillDown, setDrillDown] = useState<DrillDown | null>(null);

  function drillInto(title: string, filteredCases: Case[]) {
    setDrillDown({ title, cases: filteredCases });
  }

  const [attendance, setAttendance] = useState<AttendanceDay[]>([]);
  const [leave, setLeave] = useState<LeaveDay[]>([]);
  const [sheetFor, setSheetFor] = useState<string | null>(null);

  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  /* Only the newest request may fill the page: paging quickly through months
     must not leave an older month's figures under a newer month's name. */
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setState('loading');
    // `to` is exclusive for attendance, so ask for the first of the next month
    const nextMonth = format(startOfMonth(addMonths(month, 1)), 'yyyy-MM-dd');
    try {
      const [data, att, lv, lsMonth, wa] = await Promise.all([
        getCasesForRange(rangeStart, rangeEnd),
        getTeamAttendance(rangeStart, nextMonth),
        getTeamLeave(rangeStart, rangeEnd),
        getStoreSales(null, rangeStart, rangeEnd),
        // Named for the week, but it counts any range: here, the month.
        getTeamWeekContacts(rangeStart, rangeEnd).catch(() => [] as WeekContacts[]),
      ]);
      if (mine !== latest.current) return;
      setLs(lsMonth);
      setContacts(wa);
      setCases(data);
      setAttendance(att);
      setLeave(lv);
      setState('ready');
    } catch {
      if (mine === latest.current) setState('failed');
    }
  }, [rangeStart, rangeEnd, month]);

  useEffect(() => { load(); }, [load]);

  const stats = useMemo(() => {
    const sales = cases.filter(c => c.caseType === 'Sale');
    const followups = cases.filter(c => c.caseType === 'Follow-up');
    const lost = cases.filter(c => c.caseType === 'Lost Sale');
    /* The count and the takings are Lightspeed's when it has any for the month. The brand
       tables below still come from the sales typed in the app (Lightspeed's line items are
       not read here yet), so after Manual Sale is retired they only cover older sales. */
    const useLs = !!ls && ls.sales > 0;
    const saleCount = useLs ? ls!.sales : sales.length;
    const revenue = useLs && ls!.revenue !== null ? ls!.revenue : sales.reduce((s, c) => s + (c.amountKD || 0), 0);
    /* Buyers are not logged as visits any more, so with the till's count each sale is one more visitor;
       counting only the logged visits made conversion read too high, even past 100%. */
    const totalVisitors = visitorsOnDay(cases, saleCount, useLs);
    const visitorConv = totalVisitors > 0 ? Math.round((saleCount / totalVisitors) * 100) : 0;

    const leaderboard = buildTeam(cases, useLs ? ls : null, contacts);
    const attendanceBy = summariseAttendance(attendance, leave, rangeStart, rangeEnd);

    const lostReasonMap: Record<string, number> = {};
    for (const c of lost) { const r = c.lostReason || 'Other'; lostReasonMap[r] = (lostReasonMap[r] || 0) + 1; }
    const lostReasons = Object.entries(lostReasonMap).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

    // Brand-level analytics — uses getEffectiveItems for multi-item sale support
    const brandSalesMap: Record<string, { count: number; kd: number }> = {};
    for (const c of sales) {
      const items = getEffectiveItems(c);
      for (const item of items) {
        const key = item.brand || 'Unknown';
        if (!brandSalesMap[key]) brandSalesMap[key] = { count: 0, kd: 0 };
        brandSalesMap[key].count++;
        brandSalesMap[key].kd += item.amountKD || 0;
      }
      // Count the transaction as 1 sale per transaction (already counted above via items count)
      // but for cases with no items, fall back
      if (items.length === 0) {
        const key = c.brand || c.product || 'Unknown';
        if (!brandSalesMap[key]) brandSalesMap[key] = { count: 0, kd: 0 };
        brandSalesMap[key].count++;
        brandSalesMap[key].kd += c.amountKD || 0;
      }
    }
    const brandSales = Object.entries(brandSalesMap)
      .map(([brand, d]) => ({ brand, ...d }))
      .sort((a, b) => b.kd - a.kd)
      .slice(0, 8);

    const brandLostMap: Record<string, number> = {};
    for (const c of lost) {
      const key = c.brand || c.product || 'Unknown';
      brandLostMap[key] = (brandLostMap[key] || 0) + 1;
    }
    const brandLost = Object.entries(brandLostMap)
      .map(([brand, count]) => ({ brand, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const followUpBrands: Record<string, number> = {};
    for (const c of followups) { const k = c.brand || c.product; if (k) followUpBrands[k] = (followUpBrands[k] || 0) + 1; }

    return {
      sales, saleCount, followups, lost, revenue, visitorConv, totalVisitors, useLs,
      leaderboard, attendanceBy, lostReasons, brandSales, brandLost,
      brandWanted: Object.entries(followUpBrands).map(([brand, count]) => ({ brand, count })).sort((a, b) => b.count - a.count).slice(0, 8),
      openFollowUps: followups.filter(c => c.status === 'Open').length,
    };
  }, [cases, ls, contacts, attendance, leave, rangeStart, rangeEnd]);


  const channels = activeChannels(ls?.channels);

  return (
    <div className="space-y-6">
      {/* The month, and its result, as one block: the takings are what this page is opened for. */}
      <section className="card">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-1 py-1">
          <button onClick={() => setMonth(m => subMonths(m, 1))}
            className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 active:bg-slate-100" aria-label="Previous month">
            <ChevronLeft className="w-5 h-5" />
          </button>
          <div className="text-center min-w-0">
            <div className="font-bold text-slate-900 leading-tight">{format(month, 'MMMM yyyy')}</div>
            {isThisMonth && <div className="text-[13px] text-slate-500">so far, to {format(new Date(), 'd MMM')}</div>}
          </div>
          <button onClick={() => setMonth(m => startOfMonth(addMonths(m, 1)))}
            disabled={isThisMonth}
            className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 active:bg-slate-100 disabled:opacity-30"
            aria-label="Next month">
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>

        {state === 'loading' && <p role="status" className="px-4 py-10 text-center text-sm text-slate-500">Loading…</p>}

        {state === 'failed' && (
          <div role="alert" className="flex items-center justify-between gap-3 p-4">
            <p className="text-sm font-semibold text-rose-700">This month didn't load.</p>
            <button type="button" onClick={load}
              className="min-h-[44px] rounded-xl border border-rose-200 bg-white px-4 text-sm font-semibold text-rose-700 active:bg-rose-50">Retry</button>
          </div>
        )}

        {state === 'ready' && (
          <div className="p-4">
            <p className="text-sm text-slate-600">Takings</p>
            <p className="mt-0.5 text-3xl font-bold leading-tight text-slate-900 tabular-nums">
              {formatKDCompact(stats.revenue)} <span className="text-base font-semibold text-slate-500">KD</span>
            </p>
            <p className="mt-0.5 text-[13px] text-slate-500">
              {stats.useLs ? `Shops only, from Lightspeed · ${syncedLabel(ls!.asOf)}` : 'From sales typed in the app'}
            </p>
            {!ls && (
              <p className="mt-2 text-[13px] font-medium text-amber-700">
                Lightspeed didn't load, so these figures may be too low.{' '}
                <button type="button" onClick={load} className="relative font-semibold underline underline-offset-2 after:absolute after:-inset-3 after:content-['']">Retry</button>
              </p>
            )}

            <dl className="mt-4 grid grid-cols-4 gap-2 border-t border-slate-200 pt-3">
              <Figure label="Sales" value={String(stats.saleCount)} />
              <Figure label="Visitors" value={String(stats.totalVisitors)} />
              <Figure label="Bought" value={stats.totalVisitors > 0 ? `${stats.visitorConv}%` : '—'} />
              <Figure label="To follow up" value={String(stats.openFollowUps)} />
            </dl>

            {channels.length > 0 && (
              <div className="mt-3 border-t border-slate-200 pt-3 text-[13px] text-slate-600">
                <p className="text-slate-500">Not in the takings above</p>
                {channels.map(c => <p key={c.code} className="mt-0.5">{channelLine(c)}</p>)}
              </div>
            )}
          </div>
        )}
      </section>

      {state === 'ready' && (
        <>
          <section>
            <TeamSection
              team={stats.leaderboard}
              attendanceBy={stats.attendanceBy}
              onOpen={(name) => drillInto(`${name} — All Cases`, cases.filter(c => c.staff === name))}
              onSheet={(name) => setSheetFor(name)}
            />
          </section>

          <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
            <BarList title="Why sales were lost" tone="lost"
              rows={stats.lostReasons.map(r => ({ name: r.name, size: r.count, label: String(r.count) }))}
              onPick={(name) => drillInto(`Lost Reason: ${name}`,
                stats.lost.filter(c => (c.lostReason || 'Other') === name))} />
            <BarList title="Brands we lost sales on" tone="lost"
              rows={stats.brandLost.map(r => ({ name: r.brand, size: r.count, label: String(r.count) }))}
              onPick={(name) => drillInto(`Lost Opportunities — ${name}`,
                stats.lost.filter(c => (c.brand || c.product || 'Unknown') === name))} />
            <BarList title="Brands interested customers asked for" tone="plain"
              rows={stats.brandWanted.map(r => ({ name: r.brand, size: r.count, label: String(r.count) }))}
              onPick={(name) => drillInto(`Interested — ${name}`,
                stats.followups.filter(c => (c.brand || c.product) === name))} />
            <BarList title="Sales by brand" tone="plain"
              /* Lightspeed's sales are not split by brand here, so say how few of them this covers. */
              note={stats.useLs ? `Only the ${stats.sales.length} typed in the app, out of ${stats.saleCount} sales` : undefined}
              rows={stats.brandSales.map(r => ({ name: r.brand, size: r.kd, label: `${formatKDCompact(r.kd)} KD` }))}
              onPick={(name) => drillInto(`Sales — ${name}`,
                stats.sales.filter(c => {
                  const items = getEffectiveItems(c);
                  return items.some(i => (i.brand || 'Unknown') === name) ||
                    (items.length === 0 && (c.brand || c.product || 'Unknown') === name);
                }))} />
          </div>
        </>
      )}

      {sheetFor && (
        <AttendanceSheet
          name={sheetFor} month={month} rows={attendance} leave={leave}
          onClose={() => setSheetFor(null)}
        />
      )}

      {drillDown && (
        <DrillDownModal drillDown={drillDown} onClose={() => setDrillDown(null)} />
      )}
    </div>
  );
}


type TeamView = 'list' | 'cards';
const VIEW_KEY = 'dsr.team.view';
function savedView(): TeamView {
  try { return localStorage.getItem(VIEW_KEY) === 'cards' ? 'cards' : 'list'; } catch { return 'list'; }
}

interface TeamProps {
  team: TeamMember[];
  onOpen: (name: string) => void;
  onSheet: (name: string) => void;
  attendanceBy: Record<string, AttendanceSummary>;
  subtitle?: string;
}

/* Entries per day worked, so someone who worked half the month is not read as half as busy. */
const perDay = (s: TeamMember, a: AttendanceSummary | undefined) =>
  a && a.days > 0 ? s.entries / a.days : null;

/**
 * The manager's view of the team, as a list (one row each, sortable) or as
 * cards. The phone remembers which.
 *
 * Close rate is shown only once somebody has logged a lost sale this month.
 * Sales come from the till but lost sales only from what people type, so with
 * none typed every rate reads 100% and says nothing.
 */
function TeamSection(props: TeamProps) {
  const [view, setView] = useState<TeamView>(savedView);
  const choose = (v: TeamView) => {
    setView(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* private mode: just this visit */ }
  };
  const showClose = props.team.some(s => s.lost > 0);
  const { team, subtitle } = props;
  return (
    <>
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 className="text-lg font-bold text-slate-900">Team{subtitle ? <span className="font-normal text-slate-500 text-sm ml-2">{subtitle}</span> : null}</h2>
        <div className="inline-flex rounded-xl bg-slate-100 p-0.5" role="group" aria-label="Team view">
          {([['list', List, 'List'], ['cards', LayoutGrid, 'Cards']] as const).map(([v, Icon, label]) => (
            <button key={v} type="button" onClick={() => choose(v)} aria-pressed={view === v}
              className={`relative inline-flex h-9 items-center gap-1.5 px-3 rounded-[10px] text-sm font-semibold after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] ${view === v ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}>
              <Icon className="w-4 h-4" /> {label}
            </button>
          ))}
        </div>
      </div>
      {team.length === 0 ? (
        <p className="card p-4 text-slate-600 text-sm">Nobody has sold or logged anything this month.</p>
      ) : view === 'list'
        ? <TeamList {...props} showClose={showClose} />
        : <TeamCards {...props} showClose={showClose} />}
    </>
  );
}

type SortKey = 'kd' | 'sales' | 'entries' | 'perDay' | 'interested' | 'lost' | 'browsing' | 'numbers' | 'whatsapp' | 'messaged' | 'days' | 'late' | 'close';

/** What each column is called when it is read on its own, as on a phone. */
const MEASURE: Record<SortKey, string> = {
  kd: 'Takings', sales: 'Sales', close: 'Close rate', entries: 'Entries', perDay: 'Entries per day',
  interested: 'Interested customers', lost: 'Lost sales', browsing: 'Browsing visitors',
  numbers: 'Phone numbers taken', whatsapp: 'WhatsApp messages', messaged: 'Customers messaged',
  days: 'Days worked', late: 'Days late',
};

/** Measures whose team total means something; the same ones the table totals. */
const ADDS_UP: SortKey[] = ['kd', 'sales', 'entries', 'interested', 'lost', 'browsing', 'whatsapp', 'late'];

/**
 * One row per salesperson. On a wide screen it is a table: tap a column to sort
 * by it. Thirteen columns do not fit a phone, so there the measure is chosen
 * from a list and each row shows that one large, with the usual ones under it.
 */
function TeamList({ team, onOpen, onSheet, attendanceBy, showClose }: TeamProps & { showClose: boolean }) {
  const [sort, setSort] = useState<SortKey>('kd');
  const value = (s: TeamMember, k: SortKey): number => {
    const a = attendanceBy[s.name];
    switch (k) {
      case 'perDay': return perDay(s, a) ?? -1;
      case 'numbers': return s.talks > 0 ? s.withNumber / s.talks : -1;
      case 'days': return a?.days ?? 0;
      case 'late': return a?.late ?? 0;
      case 'close': return s.sales + s.lost > 0 ? s.conv : -1;
      default: return s[k];
    }
  };
  const rows = [...team].sort((x, y) => value(y, sort) - value(x, sort) || y.kd - x.kd);
  const cols: { key: SortKey; label: string; title: string }[] = [
    { key: 'kd', label: 'KD', title: 'Takings from Lightspeed' },
    { key: 'sales', label: 'Sales', title: 'Sales from Lightspeed' },
    ...(showClose ? [{ key: 'close' as const, label: 'Close', title: 'Sales out of sales and lost sales' }] : []),
    { key: 'entries', label: 'Entries', title: 'Everything they logged' },
    { key: 'perDay', label: 'Per day', title: 'Entries per day worked' },
    { key: 'interested', label: 'Interested', title: 'Interested customers logged' },
    { key: 'lost', label: 'Lost', title: 'Lost sales logged' },
    { key: 'browsing', label: 'Browsing', title: 'Browsing visitors logged' },
    { key: 'numbers', label: 'Numbers', title: 'Customer conversations with a phone number' },
    { key: 'whatsapp', label: 'WhatsApp', title: 'WhatsApp messages sent from the app' },
    { key: 'messaged', label: 'Customers', title: 'Different customers messaged on WhatsApp' },
    { key: 'days', label: 'Days', title: 'Days clocked in' },
    { key: 'late', label: 'Late', title: 'Days clocked in late' },
  ];
  const show = (s: TeamMember, k: SortKey): string => {
    const v = value(s, k);
    if (k === 'numbers') return s.talks > 0 ? `${s.withNumber}/${s.talks}` : '—';
    if (v < 0) return '—';
    return k === 'kd' ? `${formatKDCompact(v)} KD` : k === 'close' ? `${v}%` : k === 'perDay' ? v.toFixed(1) : String(v);
  };
  const most = Math.max(0, ...team.map(s => value(s, sort)));
  const cell = 'px-2.5 py-2.5 text-right tabular-nums whitespace-nowrap';
  const sum = (f: (s: TeamMember) => number) => team.reduce((t, s) => t + f(s), 0);
  const totalTalks = sum(s => s.talks);
  return (
    <>
    <div className="card lg:hidden">
      <label className="flex items-center justify-between gap-3 border-b border-slate-200 pl-4 pr-2 text-sm text-slate-600">
        <span className="shrink-0">Sort by</span>
        <select value={sort} onChange={e => setSort(e.target.value as SortKey)}
          className="min-h-[44px] min-w-0 bg-transparent text-right text-base font-semibold text-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 rounded-lg">
          {cols.map(c => <option key={c.key} value={c.key}>{MEASURE[c.key]}</option>)}
        </select>
      </label>
      <ul>
        {rows.map(s => {
          const a = attendanceBy[s.name];
          const usual = [
            ...s.outletList,
            sort === 'kd' ? `${s.sales} sale${s.sales === 1 ? '' : 's'}` : `${formatKDCompact(s.kd)} KD`,
            sort !== 'days' && `${a?.days ?? 0} day${a?.days === 1 ? '' : 's'}`,
          ].filter(Boolean).join(' · ');
          return (
            <li key={s.name} className="flex items-center border-b border-slate-200 last:border-0">
              <button type="button" onClick={() => onOpen(s.name)} className="min-w-0 flex-1 py-3 pl-4 pr-1 text-left active:bg-slate-50">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 font-bold leading-snug text-slate-900">{s.name}</span>
                  <span className="shrink-0 text-lg font-bold leading-snug text-slate-900 tabular-nums">{show(s, sort)}</span>
                </span>
                <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-slate-100">
                  <span className="block h-full rounded-full bg-brand-600" style={{ width: `${most > 0 ? Math.max(0, value(s, sort)) / most * 100 : 0}%` }} />
                </span>
                <span className="mt-1.5 block text-[13px] text-slate-600">
                  {usual}{sort !== 'late' && a && a.late > 0 && <> · <span className="whitespace-nowrap font-semibold text-amber-700">{a.late} late</span></>}
                </span>
              </button>
              <button type="button" onClick={() => onSheet(s.name)} aria-label={`Attendance for ${s.name}`}
                className="mr-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-brand-700 active:bg-slate-100">
                <CalendarDays className="w-5 h-5" />
              </button>
            </li>
          );
        })}
      </ul>
      {ADDS_UP.includes(sort) && (
        <p className="flex justify-between gap-3 border-t border-slate-200 py-3 pl-4 pr-[52px] text-sm font-semibold text-slate-600">
          <span>Team</span>
          <span className="tabular-nums">{sort === 'kd' ? `${formatKDCompact(sum(s => s.kd))} KD` : sum(s => value(s, sort))}</span>
        </p>
      )}
    </div>

    <div className="card hidden overflow-x-auto lg:block">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-slate-100">
            <th className="sticky left-0 z-10 bg-white text-left px-3 py-2.5 text-[13px] font-semibold text-slate-500">Salesperson</th>
            {cols.map(c => (
              <th key={c.key} className="p-0 text-right" aria-sort={sort === c.key ? 'descending' : undefined}>
                <button type="button" title={c.title} onClick={() => setSort(c.key)}
                  className={`w-full px-2.5 py-2.5 text-right text-[13px] font-semibold whitespace-nowrap ${sort === c.key ? 'text-brand-700' : 'text-slate-500 hover:text-slate-600'}`}>
                  {c.label}{sort === c.key ? ' ↓' : ''}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(s => {
            const a = attendanceBy[s.name];
            const pd = perDay(s, a);
            return (
              <tr key={s.name} className="border-b border-slate-50 last:border-0 hover:bg-slate-50/60">
                <td className="sticky left-0 z-10 bg-white p-0">
                  <button type="button" onClick={() => onOpen(s.name)} className="w-full text-left px-3 py-2 min-w-[120px]">
                    <span className="block font-semibold text-slate-900 whitespace-nowrap">{s.name}</span>
                    <span className="block text-[13px] text-slate-500 whitespace-nowrap">{s.outletList.length > 0 ? s.outletList.join(' · ') : 'No outlet'}</span>
                  </button>
                </td>
                <td className={`${cell} font-bold text-brand-700`}>{formatKDCompact(s.kd)}</td>
                <td className={cell}>{s.sales}</td>
                {showClose && <td className={cell}>{s.sales + s.lost > 0 ? `${s.conv}%` : '—'}</td>}
                <td className={`${cell} font-semibold text-slate-900`}>{s.entries}</td>
                <td className={cell}>{pd === null ? '—' : pd.toFixed(1)}</td>
                <td className={cell}>{s.interested}</td>
                <td className={`${cell} ${s.lost > 0 ? 'text-rose-600' : 'text-slate-500'}`}>{s.lost}</td>
                <td className={cell}>{s.browsing}</td>
                <td className={`${cell} ${s.talks > 0 && s.withNumber === 0 ? 'text-amber-700' : ''}`}>{s.talks > 0 ? `${s.withNumber}/${s.talks}` : '—'}</td>
                <td className={`${cell} ${s.whatsapp === 0 ? 'text-slate-500' : 'text-slate-900 font-semibold'}`}>{s.whatsapp}</td>
                <td className={`${cell} ${s.messaged === 0 ? 'text-slate-500' : ''}`}>{s.messaged}</td>
                <td className="p-0 text-right">
                  <button type="button" onClick={() => onSheet(s.name)} title="Open attendance"
                    className="w-full px-2.5 py-2.5 text-right tabular-nums text-brand-700 font-semibold underline decoration-brand-200 underline-offset-2">
                    {a?.days ?? 0}
                  </button>
                </td>
                <td className={`${cell} ${a && a.late > 0 ? 'text-amber-700 font-semibold' : 'text-slate-500'}`}>{a?.late ?? 0}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="border-t border-slate-200 text-slate-500">
            <td className="sticky left-0 z-10 bg-white px-3 py-2.5 text-[13px] font-semibold">Team</td>
            <td className={`${cell} font-semibold`}>{formatKDCompact(sum(s => s.kd))}</td>
            <td className={cell}>{sum(s => s.sales)}</td>
            {showClose && <td className={cell} />}
            <td className={`${cell} font-semibold`}>{sum(s => s.entries)}</td>
            <td className={cell} />
            <td className={cell}>{sum(s => s.interested)}</td>
            <td className={cell}>{sum(s => s.lost)}</td>
            <td className={cell}>{sum(s => s.browsing)}</td>
            <td className={cell}>{totalTalks > 0 ? `${sum(s => s.withNumber)}/${totalTalks}` : '—'}</td>
            <td className={cell}>{sum(s => s.whatsapp)}</td>
            <td className={cell} />
            <td className={cell} />
            <td className={cell}>{sum(s => attendanceBy[s.name]?.late ?? 0)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
    </>
  );
}

/** One card per salesperson. */
function TeamCards({ team, onOpen, onSheet, attendanceBy, showClose }: TeamProps & { showClose: boolean }) {
  const top = team[0]?.kd ?? 0;
  return (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {team.map((s, i) => {
            const pd = perDay(s, attendanceBy[s.name]);
            return (
            <button key={s.name} type="button" onClick={() => onOpen(s.name)}
              className="card p-4 text-left hover:border-brand-200 hover:shadow-md transition-all focus:outline-none focus:ring-2 focus:ring-brand-200">
              <div className="flex items-start gap-2 mb-3">
                <span className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${i === 0 && s.kd > 0 ? 'bg-amber-400 text-amber-900' : 'bg-slate-100 text-slate-500'}`}>{i + 1}</span>
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-900 truncate">{s.name}</div>
                  <div className="text-[13px] text-slate-500 truncate">
                    {s.outletList.length > 0 ? s.outletList.join(' · ') : 'No outlet'}
                  </div>
                </div>
              </div>

              <div className="flex items-baseline gap-1.5">
                <span className="text-2xl font-bold text-brand-700 leading-none">{formatKDCompact(s.kd)}</span>
                <span className="text-xs font-semibold text-slate-500">KD</span>
              </div>
              <div className="mt-1.5 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                <div className="h-full bg-brand-500 rounded-full" style={{ width: `${top > 0 ? (s.kd / top) * 100 : 0}%` }} />
              </div>

              <div className="grid grid-cols-3 gap-2 mt-3 text-center">
                <StaffStat label="Sales" value={String(s.sales)}
                  sub={showClose && s.sales + s.lost > 0 ? `${s.conv}% close` : undefined} subTone="muted" />
                <StaffStat label="Avg sale" value={s.sales > 0 ? formatKDCompact(s.avg) : '—'} />
                <StaffStat label="Entries" value={String(s.entries)}
                  sub={pd === null ? undefined : `${pd.toFixed(1)} a day`} subTone="muted" />
                <StaffStat label="Lost" value={String(s.lost)} tone={s.lost > 0 ? 'bad' : 'muted'} />
                <StaffStat label="Browsing" value={String(s.browsing)} />
                <StaffStat label="Open FU" value={String(s.openFU)}
                  tone={s.overdueFU > 0 ? 'bad' : s.openFU > 0 ? 'warn' : 'muted'}
                  sub={s.overdueFU > 0 ? `${s.overdueFU} overdue` : undefined} />
              </div>

              {/* How they follow customers up: WhatsApp from the app, and numbers kept */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3 text-[13px] text-slate-600">
                <span className="inline-flex items-center gap-1">
                  <MessageCircle className="w-4 h-4 text-slate-500 shrink-0" />
                  {s.whatsapp > 0
                    ? <><span className="font-semibold">{s.whatsapp}</span> WhatsApp to {s.messaged} customer{s.messaged === 1 ? '' : 's'}</>
                    : <span className="text-slate-500">No WhatsApp</span>}
                </span>
                {s.talks > 0 && (
                  <span className={`inline-flex items-center gap-1 ${s.withNumber === 0 ? 'text-amber-700' : ''}`}>
                    <Phone className="w-4 h-4 shrink-0 opacity-60" />
                    <span className="font-semibold">{s.withNumber}/{s.talks}</span> numbers
                  </span>
                )}
              </div>

              {/* Attendance for the same month, from the clock-in records */}
              {(() => {
                const a = attendanceBy[s.name];
                return (
                  <div className="mt-3 pt-2.5 border-t border-slate-100">
                    <div className="flex items-center gap-3 text-[13px]">
                      <span className="flex items-center gap-1 text-slate-600">
                        <Clock className="w-4 h-4 text-slate-500 shrink-0" />
                        {a && a.days > 0
                          ? <><span className="font-semibold">{Math.round(a.hours)}h</span> over {a.days} day{a.days === 1 ? '' : 's'}{a.shifts > a.days ? ` · ${a.shifts} shifts` : ''}</>
                          : <span className="text-slate-500">No clock-ins</span>}
                      </span>
                      {a && a.late > 0 && <span className="text-amber-700 font-medium">{a.late} late</span>}
                      {a && a.leaveDays > 0 && <span className="text-blue-600">{a.leaveDays}d leave</span>}
                    </div>
                    {a && a.openShifts > 0 && (
                      <div className="text-xs text-slate-500 mt-0.5">
                        {a.openShifts} shift{a.openShifts === 1 ? '' : 's'} never clocked out
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 mt-2">
                      {s.topBrand
                        ? <span className="text-[13px] text-slate-500 truncate">Best brand <span className="font-semibold text-slate-700">{s.topBrand}</span></span>
                        : <span />}
                      <span
                        role="button" tabIndex={0}
                        onClick={(e) => { e.stopPropagation(); onSheet(s.name); }}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onSheet(s.name); } }}
                        className="shrink-0 inline-flex items-center gap-1 text-[13px] font-semibold text-brand-700 bg-brand-50 relative h-9 px-3 rounded-xl cursor-pointer after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']">
                        <CalendarDays className="w-4 h-4" /> Attendance
                      </span>
                    </div>
                  </div>
                );
              })()}
            </button>
            );
          })}
        </div>
  );
}


/**
 * Clock times, always in the shops' timezone.
 *
 * date-fns `format` uses the viewer's device clock, so an owner opening this
 * from another country would read a salesperson's 08:55 start as 05:55. The
 * date these rows are grouped by is already pinned to Kuwait in `db`; the time
 * has to be pinned the same way.
 */
const kuwaitTime = (ts: string) =>
  new Date(ts).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kuwait', hour: '2-digit', minute: '2-digit',
  });

/**
 * One person's month of attendance as a calendar.
 *
 * Every day in the month gets a square so the gaps are as visible as the
 * presence: worked (with the hours), late, on leave, Friday, or absent. Days
 * that have not happened yet are left blank rather than marked absent.
 */
/* Exported so the Team tab opens this month sheet rather than growing a second
   one. It renders its own modal and takes the month's rows, which is why the
   caller fetches them. */
export function AttendanceSheet({ name, month, rows, leave, onClose }: {
  name: string; month: Date; rows: AttendanceDay[]; leave: LeaveDay[]; onClose: () => void;
}) {
  const days = eachDayOfInterval({ start: startOfMonth(month), end: endOfMonth(month) });
  const today = format(new Date(), 'yyyy-MM-dd');
  const mine = rows.filter(r => r.rosterName === name).sort((a, b) => (a.clockIn ?? '').localeCompare(b.clockIn ?? ''));
  // Several shifts can share a date, so a square summarises the whole day
  // rather than showing whichever record happened to be last in the list.
  const byDate = new Map<string, AttendanceDay[]>();
  for (const r of mine) {
    const list = byDate.get(r.date) ?? [];
    list.push(r);
    byDate.set(r.date, list);
  }
  const onLeave = (iso: string) =>
    leave.find(l => l.rosterName === name && l.start <= iso && l.end >= iso);

  const worked = byDate.size;                                   // days, not clock-ins
  const hours = mine.reduce((t, r) => t + (r.hours ?? 0), 0);
  // only the shift that opened a day can make that day late
  const lates = [...byDate.values()].filter(day => day[0].isLate && !day[0].justified).length;
  // the week starts on Saturday in Kuwait, so shift the first column accordingly
  const pad = (days[0].getDay() + 1) % 7;

  return (
    <Modal open onClose={onClose} title={`${name} — ${format(month, 'MMMM yyyy')}`} size="lg">
      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="bg-slate-50 rounded-xl py-2">
            <div className="text-lg font-bold text-slate-800 leading-none">{worked}</div>
            <div className="text-[11px] text-slate-400 mt-1">Days worked</div>
          </div>
          <div className="bg-slate-50 rounded-xl py-2">
            <div className="text-lg font-bold text-slate-800 leading-none">{Math.round(hours)}h</div>
            <div className="text-[11px] text-slate-400 mt-1">Total hours</div>
          </div>
          <div className="bg-slate-50 rounded-xl py-2">
            <div className={`text-lg font-bold leading-none ${lates > 0 ? 'text-amber-600' : 'text-slate-800'}`}>{lates}</div>
            <div className="text-[11px] text-slate-400 mt-1">Late</div>
          </div>
        </div>

        <div>
          <div className="grid grid-cols-7 gap-1 mb-1">
            {['Sa', 'Su', 'Mo', 'Tu', 'We', 'Th', 'Fr'].map(d => (
              <div key={d} className="text-[10px] font-semibold text-slate-400 text-center">{d}</div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {Array.from({ length: pad }, (_, i) => <div key={`pad${i}`} />)}
            {days.map(d => {
              const iso = format(d, 'yyyy-MM-dd');
              const day = byDate.get(iso);
              const lv = onLeave(iso);
              const future = iso > today;
              const friday = isFriday(d);

              let cls = 'bg-slate-50 text-slate-300';
              let note = '';
              if (day) {
                const dayHours = day.reduce((t, r) => t + (r.hours ?? 0), 0);
                const stillIn = day.some(r => r.hours === null);
                cls = day[0].isLate && !day[0].justified
                  ? 'bg-amber-100 text-amber-800 border border-amber-200'
                  : 'bg-emerald-100 text-emerald-800 border border-emerald-200';
                note = stillIn && dayHours === 0 ? 'open' : `${dayHours.toFixed(1)}h`;
              } else if (lv) {
                cls = 'bg-blue-100 text-blue-700 border border-blue-200';
                // a blind slice turned "Annual" into "Annu"
                note = lv.type === 'WFH' ? 'WFH' : lv.type === 'Sick' ? 'Sick' : 'Leave';
              } else if (friday) {
                cls = 'bg-slate-100 text-slate-400';
                note = '—';
              } else if (!future) {
                cls = 'bg-rose-50 text-rose-400 border border-rose-100';
                note = 'absent';
              }

              return (
                <div key={iso} className={`rounded-lg px-1 py-1.5 text-center ${cls}`}
                  title={day
                    ? day.map(r => `${kuwaitTime(r.clockIn!)}${r.clockOut ? ` → ${kuwaitTime(r.clockOut)}` : ' → still in'}`).join('\n')
                      + (day[0].location ? `\n${day[0].location}` : '')
                    : undefined}>
                  <div className="text-[11px] font-semibold leading-none">{format(d, 'd')}</div>
                  <div className="text-[9px] leading-tight mt-0.5 truncate">{note}</div>
                  {/* two dots means the day was split into two shifts */}
                  {day && day.length > 1 && (
                    <div className="text-[8px] leading-none mt-0.5 opacity-70">{'•'.repeat(Math.min(day.length, 3))}</div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-3 mt-3 text-[10px] text-slate-400">
            <span><span className="inline-block w-2 h-2 rounded bg-emerald-200 mr-1" />On time</span>
            <span><span className="inline-block w-2 h-2 rounded bg-amber-200 mr-1" />Late</span>
            <span><span className="inline-block w-2 h-2 rounded bg-blue-200 mr-1" />Leave</span>
            <span><span className="inline-block w-2 h-2 rounded bg-rose-100 mr-1" />Absent</span>
            <span><span className="inline-block w-2 h-2 rounded bg-slate-200 mr-1" />Friday</span>
          </div>
        </div>

        {mine.length > 0 && (
          <div>
            <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Clock-ins</p>
            <div className="space-y-1 max-h-56 overflow-y-auto">
              {[...mine].sort((a, b) => (b.clockIn ?? '').localeCompare(a.clockIn ?? '')).map(r => (
                <div key={r.date + r.clockIn} className="flex items-center gap-2 text-xs py-1 border-b border-slate-50 last:border-0">
                  <span className="w-20 shrink-0 text-slate-500">{format(new Date(r.date + 'T12:00:00'), 'EEE d MMM')}</span>
                  <span className="font-medium text-slate-700">{kuwaitTime(r.clockIn!)}</span>
                  <span className="text-slate-300">→</span>
                  <span className="font-medium text-slate-700">{r.clockOut ? kuwaitTime(r.clockOut) : <span className="text-amber-600">still in</span>}</span>
                  {r.hours !== null && <span className="text-slate-400">({r.hours.toFixed(1)}h)</span>}
                  {r.isLate && !r.justified && <span className="text-amber-600 ml-auto">late</span>}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** One KPI inside a team member's card. */
function StaffStat({ label, value, tone = 'plain', sub, subTone = 'bad' }: {
  label: string; value: string; tone?: 'plain' | 'good' | 'warn' | 'bad' | 'muted'; sub?: string; subTone?: 'bad' | 'muted';
}) {
  const toneClass = {
    plain: 'text-slate-800', good: 'text-emerald-600', warn: 'text-amber-700',
    bad: 'text-rose-700', muted: 'text-slate-500',
  }[tone];
  return (
    <div className="bg-slate-50 rounded-xl py-2 px-1">
      <div className={`text-base font-bold leading-none ${toneClass}`}>{value}</div>
      <div className="text-xs text-slate-600 mt-1 leading-tight">{label}</div>
      {sub && <div className={`text-xs leading-tight ${subTone === 'bad' ? 'text-rose-700' : 'text-slate-500'}`}>{sub}</div>}
    </div>
  );
}

/** One of the four figures under the takings. */
function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col-reverse justify-end">
      <dt className="text-[13px] leading-tight text-slate-600">{label}</dt>
      <dd className="text-lg font-bold leading-tight text-slate-900 tabular-nums">{value}</dd>
    </div>
  );
}

/** A short ranked list with a bar per row; tap a row to see the entries behind it. Nothing to rank, nothing shown. */
function BarList({ title, note, rows, tone, onPick }: {
  title: string; note?: string; tone: 'lost' | 'plain';
  rows: { name: string; size: number; label: string }[];
  onPick: (name: string) => void;
}) {
  if (rows.length === 0) return null;
  const most = Math.max(...rows.map(r => r.size));
  return (
    <section className="card pb-1.5 pt-4">
      <h2 className="px-4 font-bold text-slate-900">{title}</h2>
      {note && <p className="px-4 text-[13px] text-slate-500">{note}</p>}
      <ul className="mt-1">
        {rows.map(r => (
          <li key={r.name}>
            <button type="button" onClick={() => onPick(r.name)} className="flex min-h-[44px] w-full items-center gap-2 px-4 py-2 text-left active:bg-slate-50">
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="min-w-0 text-slate-700">{r.name}</span>
                  <span className="shrink-0 font-bold text-slate-900 tabular-nums">{r.label}</span>
                </span>
                <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-slate-100">
                  <span className={`block h-full rounded-full ${tone === 'lost' ? 'bg-rose-500' : 'bg-brand-600'}`} style={{ width: `${most > 0 ? (r.size / most) * 100 : 0}%` }} />
                </span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── Drill-down modal ──────────────────────────────────────────────────────────

function DrillDownModal({ drillDown, onClose }: { drillDown: DrillDown; onClose: () => void }) {
  const sorted = [...drillDown.cases].sort((a, b) =>
    b.dateLogged.localeCompare(a.dateLogged) || b.timeLogged.localeCompare(a.timeLogged)
  );

  return (
    <Modal
      open
      onClose={onClose}
      title=""
      size="lg"
      footer={<button onClick={onClose} className="btn-ghost ml-auto">Close</button>}
    >
      <div className="space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-bold text-slate-900 text-lg leading-snug">{drillDown.title}</h2>
            <p className="text-sm text-slate-400 mt-0.5">{drillDown.cases.length} case{drillDown.cases.length !== 1 ? 's' : ''}</p>
          </div>
        </div>

        {/* Case list */}
        {sorted.length === 0 ? (
          <p className="text-slate-400 text-sm text-center py-8">No cases found.</p>
        ) : (
          <div className="space-y-2.5 max-h-[480px] overflow-y-auto pr-1">
            {sorted.map(c => (
              <div key={c.id} className="bg-slate-50 rounded-2xl p-3.5">
                {/* Top row */}
                <div className="flex items-start gap-3">
                  <div className="shrink-0 text-center w-12">
                    <p className="text-[10px] font-medium text-slate-400 leading-none">
                      {format(new Date(c.dateLogged + 'T12:00:00'), 'MMM')}
                    </p>
                    <p className="text-base font-bold text-slate-700 leading-none mt-0.5">
                      {format(new Date(c.dateLogged + 'T12:00:00'), 'd')}
                    </p>
                    <p className="text-[10px] text-slate-300 leading-none mt-0.5">
                      {format(new Date(c.dateLogged + 'T12:00:00'), 'yyyy')}
                    </p>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap mb-1.5">
                      <CaseTypeBadge type={c.caseType} />
                      {c.brand && <span className="text-xs font-semibold text-slate-700">{c.brand}</span>}
                      {c.productType && <span className="text-xs text-slate-400">{c.productType}</span>}
                      <span className="text-xs text-slate-400 ml-auto shrink-0">{c.staff}</span>
                    </div>
                    {c.product && c.product !== c.brand && (
                      <p className="text-xs text-slate-500 mb-1">{c.product}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                      {c.lostReason && (
                        <span className="text-rose-600 font-medium">Reason: {c.lostReason}</span>
                      )}
                      {c.followUpAction && (
                        <span className="text-amber-700 font-medium">Action: {c.followUpAction}</span>
                      )}
                      {c.promisedCallback && (
                        <span className="text-slate-400">
                          Callback: {format(new Date(c.promisedCallback + 'T12:00:00'), 'd MMM yyyy')}
                        </span>
                      )}
                      {c.amountKD != null && c.amountKD > 0 && (
                        <span className="font-bold text-emerald-700 ml-auto">{formatKD(c.amountKD)} KD</span>
                      )}
                    </div>
                    {c.notes && (
                      <p className="text-xs text-slate-600 italic mt-1.5 leading-snug">"{c.notes}"</p>
                    )}
                    {(c.customerName || c.contact) && (
                      <p className="text-xs text-slate-400 mt-1">
                        {[c.customerName, c.contact].filter(Boolean).join(' · ')}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
