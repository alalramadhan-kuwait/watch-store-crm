import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { canActForOtherStaff } from '../utils/roles';
import { format, isToday, isBefore, differenceInDays, startOfDay, startOfMonth } from 'date-fns';
import { Phone, MessageCircle, CheckCircle, XCircle, UserX, ChevronDown, Filter, BarChart2, TrendingUp, Pencil, Plus, ShieldAlert, MoreHorizontal, PackageCheck } from 'lucide-react';
import { getOpenFollowUps, getSettings, updateCase, insertCase, nextCaseId, getBrands, getStoreSales, syncedLabel, getFollowUpSaleMatches, answerFollowUpSale, getFollowUpStockHints, type StockHint, type FollowUpSaleMatch, getUpcomingOccasions, type Occasion } from '../db';
import { WhatsAppSheet } from './WhatsAppSheet';
import { normalizePhone } from '../shared/phoneRules';
import { useNavigate } from 'react-router-dom';
import { Cake, Gift } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useLive } from '../shared/live';
import { useAppStore } from '../store';
import { useAuth } from '../context/AuthContext';
import { Modal } from './shared/Modal';
import { QuickEntryEdit } from './QuickEntryEdit';
import type { Case, AppSettings, Brand, ProductType } from '../types';
import { PRODUCT_TYPES } from '../types';
import { formatKDCompact } from '../utils/formatKD';
import { followUpUrgency, urgencyOrder } from '../utils/followUps';
import { todayKuwait } from '../shared/kuwaitTime';



/** What a row's Actions menu can start. 'edit' opens the editor, the rest confirm. */
type FollowUpAction = 'contacted' | 'won' | 'lost' | 'no_response' | 'edit' | 'whatsapp';

export function FollowUps() {
  const { showToast, activeOutlet } = useAppStore();
  const { salesName, role } = useAuth(); // audit entries name who acted, not who owns the case
  // Same question the entry page asks: is this account one identified
  // salesperson, or one that speaks for the shop?
  const canSeeEveryone = canActForOtherStaff(role);
  const [followUps, setFollowUps] = useState<Case[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [staffFilter, setStaffFilter] = useState('');
  /* Month to date, so someone chasing a list can see what it has been worth.
     Counted from the sale entries themselves, which is why a follow-up closed
     as Won appears here: it writes a real Sale under the same person. The
     follow-up row it came from is still typed Follow-up, so nothing is counted
     twice. */
  const [monthSales, setMonthSales] = useState<{ count: number; kd: number; asOf: string | null } | null>(null);
  const [matches, setMatches] = useState<FollowUpSaleMatch[]>([]);
  const [matchBusy, setMatchBusy] = useState<string | null>(null);
  const [brandFilter, setBrandFilter] = useState('');
  const [productTypeFilter, setProductTypeFilter] = useState('');
  const [urgencyFilter, setUrgencyFilter] = useState('');
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [actionCase, setActionCase] = useState<Case | null>(null);
  const [actionType, setActionType] = useState<'contacted' | 'won' | 'lost' | 'no_response' | null>(null);
  // Editing reuses Today's Log's editor, so a follow-up is corrected the same
  // way everywhere. It stays available after the day is closed: a follow-up
  // outlives the day it was logged on, and so must fixing a wrong number.
  const [editCase, setEditCase] = useState<Case | null>(null);
  /* WhatsApp opens from here with the follow-up's product in the message. It
     records the handoff and nothing else: Mark Contacted stays a separate,
     deliberate step, because opening WhatsApp is not the same as the message
     having gone. */
  const [waCase, setWaCase] = useState<Case | null>(null);
  const [occasions, setOccasions] = useState<Occasion[]>([]);
  const [waOccasion, setWaOccasion] = useState<Occasion | null>(null);
  const navigate = useNavigate();
  useEffect(() => { void getUpcomingOccasions(7).then(setOccasions).catch(() => setOccasions([])); }, []);
  const [newOpen, setNewOpen] = useState(false);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [nf, setNf] = useState({
    staff: '', brand: '', productType: 'Watch' as ProductType, product: '',
    customerName: '', contact: '', followUpAction: '', channel: '',
    promisedCallback: '', notes: '', outlet: '',
  });
  const [nfErrors, setNfErrors] = useState<Record<string, string>>({});
  /** Set one field and drop its error: a filled field must never still read red. */
  function setField<K extends keyof typeof nf>(key: K, value: (typeof nf)[K]) {
    setNf(prev => ({ ...prev, [key]: value }));
    setNfErrors(prev => (prev[key as string] ? { ...prev, [key as string]: '' } : prev));
  }
  const [nfSaving, setNfSaving] = useState(false);
  const [actionAmount, setActionAmount] = useState('');
  const [actionLostReason, setActionLostReason] = useState('');
  const [actionBumpDate, setActionBumpDate] = useState('');
  const [actionClosedDate, setActionClosedDate] = useState('');
  const [groupByBrand, setGroupByBrand] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [stockHints, setStockHints] = useState<Map<string, StockHint[]>>(new Map());
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const [fu, s, b, h] = await Promise.all([getOpenFollowUps(), getSettings(), getBrands(), getFollowUpStockHints()]);
    setFollowUps(fu);
    setStockHints(h);
    setSettings(s);
    setBrands(b);
  }, []);

  useEffect(() => { load(); }, [load]);

  /* Only follow-up rows decide this list. Closing one — won, lost, no
     response — updates the follow-up row itself (a win also writes a new Sale,
     but marks the follow-up Won alongside it), so nothing is missed by not
     reloading for every visit logged at either shop. */
  useLive('followups', [{ table: 'cases', filter: 'case_type=eq.Follow-up' }], load);

  // A personal login sees only the customers they are chasing; a manager sees
  // the whole board. Matched on the roster name, not created_by, so follow-ups
  // logged under the shared account before they had their own login still
  // belong to them.
  const scoped = useMemo(
    () => (canSeeEveryone ? followUps : followUps.filter(c => c.staff === salesName)),
    [followUps, salesName, canSeeEveryone],
  );
  /* A salesperson whose DSR name was never set matches no case, so the board is
     empty. Say why: silence reads as "no follow-ups" and someone would work a
     day believing they had none. */
  const missingDsrName = !canSeeEveryone && !salesName;

  // Whose figure this is: a salesperson always sees their own. An account that
  // speaks for the shop sees the colleague it is filtered to, or the shop.
  const salesFor = canSeeEveryone ? (staffFilter || null) : salesName;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const now = new Date();
      /* This month's sales come from Lightspeed, credited to whoever rang them up. */
      const ls = await getStoreSales(null, format(startOfMonth(now), 'yyyy-MM-dd'), format(now, 'yyyy-MM-dd'));
      if (cancelled) return;
      /* `!salesFor` means two different things and only one of them is "show
         everything". For somebody who may see the whole shop it is "no colleague
         filter chosen"; for a salesperson it means their own name is missing —
         and the card then totalled the entire shop's month under the words
         "Your sales". One salesperson saw 27,450 KD of other people's takings
         that way. Without a name there is no personal figure, so there is no
         card. */
      if (!canSeeEveryone && !salesFor) { setMonthSales(null); return; }
      if (!ls) { setMonthSales(null); return; }
      const mine = salesFor ? ls.byPerson.filter(p => p.name === salesFor) : ls.byPerson;
      setMonthSales({ count: mine.reduce((t, p) => t + p.count, 0), kd: mine.reduce((t, p) => t + p.kd, 0), asOf: ls.asOf });
    })();
    return () => { cancelled = true; };
  }, [salesFor, canSeeEveryone]);

  /* Follow-ups whose customer has since bought in Lightspeed: one tap to confirm, not a form. */
  const loadMatches = useCallback(() => { void getFollowUpSaleMatches().then(setMatches); }, []);
  useEffect(() => { loadMatches(); }, [loadMatches, followUps.length]);
  async function answer(m: FollowUpSaleMatch, bought: boolean) {
    setMatchBusy(m.caseId);
    try {
      await answerFollowUpSale(m.caseId, m.saleId, bought);
      setMatches(list => list.filter(x => x.caseId !== m.caseId));
      if (bought) setFollowUps(list => list.filter(c => c.id !== m.caseId));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Could not save that.', 'error');
    } finally { setMatchBusy(null); }
  }

  // Analytics computed from the scoped list (regardless of the other filters)
  const overdue = useMemo(() => scoped.filter(c => followUpUrgency(c) === 'overdue').length, [scoped]);
  const dueToday = useMemo(() => scoped.filter(c => followUpUrgency(c) === 'today').length, [scoped]);

  const brandCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of scoped) {
      const brand = c.brand || c.product || 'Unknown';
      counts[brand] = (counts[brand] || 0) + 1;
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [scoped]);

  const productTypeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of scoped) {
      const type = c.productType || 'Watch';
      counts[type] = (counts[type] || 0) + 1;
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [scoped]);

  const topBrand = brandCounts[0]?.[0] ?? '—';
  const topProductType = productTypeCounts[0]?.[0] ?? '—';
  const demandSignals = brandCounts.filter(([, n]) => n >= 2);

  const availableBrands = useMemo(
    () => [...new Set(scoped.map(c => c.brand || c.product).filter((v): v is string => !!v))].sort(),
    [scoped],
  );
  const availableProductTypes = useMemo(
    () => [...new Set(scoped.map(c => c.productType).filter(Boolean))].sort() as string[],
    [scoped],
  );

  const filtered = useMemo(() => scoped
    .filter(c => !staffFilter || c.staff === staffFilter)
    .filter(c => !brandFilter || c.brand === brandFilter || c.product === brandFilter)
    .filter(c => !productTypeFilter || c.productType === productTypeFilter)
    .filter(c => !urgencyFilter || followUpUrgency(c) === urgencyFilter)
    .sort((a, b) => {
      const diff = urgencyOrder[followUpUrgency(a)] - urgencyOrder[followUpUrgency(b)];
      if (diff !== 0) return diff;
      return (a.promisedCallback || '').localeCompare(b.promisedCallback || '');
    }),
    [scoped, staffFilter, brandFilter, productTypeFilter, urgencyFilter],
  );

  /** Follow-ups as [group, items] — one group when off, one per brand when grouping is on. */
  const groupedFollowUps = useMemo<[string, Case[]][]>(() => {
    if (!groupByBrand) return [['all', filtered]];
    const map = new Map<string, Case[]>();
    for (const c of filtered) {
      const brand = c.brand || c.product || 'No brand';
      if (!map.has(brand)) map.set(brand, []);
      map.get(brand)!.push(c);
    }
    // biggest demand first, so the brands customers are waiting on lead
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  }, [filtered, groupByBrand]);

  function openNew() {
    setNf({
      // a personal login always files under its own roster name
      staff: salesName ?? '',
      brand: '', productType: 'Watch', product: '',
      customerName: '', contact: '', followUpAction: '', channel: '',
      // tomorrow, like Quick Entry — a callback promised for today is unusual
      promisedCallback: format(new Date(Date.now() + 86400000), 'yyyy-MM-dd'),
      notes: '',
      // an entry with no outlet is invisible to every per-outlet report, so it
      // is asked for whenever the session has not already pinned one
      outlet: activeOutlet ?? '',
    });
    setNfErrors({});
    setNewOpen(true);
  }

  async function saveNew() {
    // the same required fields Quick Entry enforces, so both doors produce
    // follow-ups the shop can actually act on
    const errs: Record<string, string> = {};
    if (!nf.staff) errs.staff = 'Required';
    if (!nf.outlet) errs.outlet = 'Required';
    if (!nf.brand) errs.brand = 'Select a brand';
    if (!nf.followUpAction) errs.followUpAction = 'Select an action';
    if (!nf.contact.trim()) errs.contact = 'Required for follow-ups';
    if (!nf.promisedCallback) errs.promisedCallback = 'Required';
    if (!nf.notes.trim()) errs.notes = 'Describe what the customer needs';
    setNfErrors(errs);
    if (Object.keys(errs).length > 0) return;

    setNfSaving(true);
    try {
      const now = new Date();
      const dateStr = format(now, 'yyyy-MM-dd');
      await insertCase({
        caseId: await nextCaseId(dateStr),
        dateLogged: dateStr,
        timeLogged: format(now, 'HH:mm'),
        staff: nf.staff,
        outlet: nf.outlet,
        caseType: 'Follow-up',
        brand: nf.brand,
        productType: nf.productType,
        product: nf.product.trim() || nf.brand,
        customerName: nf.customerName.trim() || undefined,
        contact: nf.contact.trim(),
        followUpAction: nf.followUpAction,
        channel: nf.channel || undefined,
        promisedCallback: nf.promisedCallback,
        notes: nf.notes.trim(),
        status: 'Open',
        dayLocked: false,
        auditLog: [{ timestamp: now.toISOString(), action: 'created', by: salesName ?? nf.staff }],
      });
      setNewOpen(false);
      showToast('Follow-up added.', 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not add the follow-up.', 'error');
    } finally {
      setNfSaving(false);
    }
  }

  function openAction(c: Case, type: FollowUpAction) {
    if (type === 'edit') { setEditCase(c); return; }
    if (type === 'whatsapp') {
      if (!c.customerId) { showToast('This follow-up has no customer number to message.', 'error'); return; }
      setWaCase(c); return;
    }
    setActionCase(c);
    setActionType(type);
    setActionAmount('');
    setActionLostReason('');
    setActionBumpDate(format(new Date(), 'yyyy-MM-dd'));
    setActionClosedDate(format(new Date(), 'yyyy-MM-dd'));
  }

  async function handleAction() {
    if (!actionCase?.id || !actionType) return;
    setSaving(true);
    try {
      const now = new Date();
      const nowStr = now.toISOString();
      const todayStr = format(now, 'yyyy-MM-dd');

      if (actionType === 'contacted') {
        await updateCase(actionCase.id, {
          lastContactDate: todayStr,
          promisedCallback: actionBumpDate || actionCase.promisedCallback,
          // The call-back date in force when they called, so the monthly levels can
          // tell a contact on time from a late one after the date moves on.
          auditLog: [...actionCase.auditLog, { timestamp: nowStr, action: 'contacted', by: salesName ?? actionCase.staff,
            ...(actionCase.promisedCallback ? { note: `due ${actionCase.promisedCallback}` } : {}) }],
        });
        showToast('Marked as contacted.', 'success');
      }

      if (actionType === 'won') {
        // closed date lets old sales be recorded on the day they actually closed
        const closedStr = actionClosedDate || todayStr;
        const saleId = await nextCaseId(closedStr);
        await insertCase({
          caseId: saleId,
          dateLogged: closedStr,
          timeLogged: format(now, 'HH:mm'),
          staff: actionCase.staff,
          outlet: actionCase.outlet,
          customerName: actionCase.customerName,
          contact: actionCase.contact,
          caseType: 'Sale',
          product: actionCase.product,
          amountKD: actionAmount ? Number(actionAmount) : undefined,
          status: 'Won',
          dayLocked: false,
          linkedCaseId: actionCase.caseId,
          auditLog: [{ timestamp: nowStr, action: 'converted', by: salesName ?? actionCase.staff, note: `From follow-up ${actionCase.caseId}${(actionClosedDate && actionClosedDate !== todayStr) ? ` · closed ${actionClosedDate}` : ''}` }],
        });
        await updateCase(actionCase.id, {
          status: 'Won',
          linkedCaseId: saleId,
          lastContactDate: actionClosedDate || todayStr,
          auditLog: [...actionCase.auditLog, { timestamp: nowStr, action: 'converted', by: salesName ?? actionCase.staff, note: `Closed — Won on ${actionClosedDate || todayStr}` }],
        });
        showToast('Converted to sale. It counts on the follow-up, not in today\u2019s figures.', 'success');
      }

      if (actionType === 'lost') {
        await updateCase(actionCase.id, {
          status: 'Lost',
          lostReason: actionLostReason || undefined,
          lastContactDate: actionClosedDate || todayStr,
          auditLog: [...actionCase.auditLog, { timestamp: nowStr, action: 'status_changed', by: salesName ?? actionCase.staff, note: `Closed — Lost on ${actionClosedDate || todayStr}` }],
        });
        showToast('Marked as lost.', 'info');
      }

      if (actionType === 'no_response') {
        await updateCase(actionCase.id, {
          status: 'No Response',
          auditLog: [...actionCase.auditLog, { timestamp: nowStr, action: 'status_changed', by: salesName ?? actionCase.staff, note: 'No Response' }],
        });
        showToast('Marked as no response.', 'info');
      }

      setActionCase(null);
      setActionType(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update the follow-up.', 'error');
      load(); // immediate UI refresh
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="px-4 pt-6 pb-32 max-w-lg mx-auto lg:max-w-none lg:px-8">
      {/* Title */}
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-slate-900">Follow-ups</h1>
          <p className="text-slate-500 text-sm mt-0.5">Open cases across all dates</p>
        </div>
        <button
          onClick={openNew}
          className="shrink-0 flex items-center gap-1.5 bg-brand-700 text-white text-sm font-semibold px-3.5 py-2 rounded-xl active:bg-brand-800 hover:bg-brand-800 transition-colors touch-manipulation"
        >
          <Plus className="w-4 h-4" /> New
        </button>
      </div>

      {/* Occasions in the next week, for the customers this login knows.
          Not follow-ups — nobody promised a call — but the same page, because
          this is where somebody stands when deciding who to message today. */}
      {occasions.length > 0 && (
        <div className="card p-4 mb-4 border-pink-100 bg-pink-50/40">
          <div className="flex items-center justify-between mb-2">
            <h2 className="font-bold text-slate-900 text-sm flex items-center gap-1.5"><Cake className="w-4 h-4 text-pink-500" /> This week's occasions</h2>
            <button onClick={() => navigate('/crm?tab=occasions')} className="text-xs font-semibold text-brand-700">All</button>
          </div>
          <div className="divide-y divide-pink-100">
            {occasions.slice(0, 6).map(o => (
              <div key={`${o.customerId}-${o.kind}-${o.date}`} className="flex items-center gap-3 py-2">
                {o.kind === 'birthday' ? <Cake className="w-4 h-4 text-pink-500 shrink-0" /> : <Gift className="w-4 h-4 text-violet-500 shrink-0" />}
                <button onClick={() => navigate(`/crm?customer=${o.customerId}`)} className="flex-1 min-w-0 text-left">
                  <span className="block text-sm font-semibold text-slate-800 truncate">{o.name}</span>
                  <span className="block text-xs text-slate-500">{o.label} · {o.daysUntil === 0 ? 'today' : o.daysUntil === 1 ? 'tomorrow' : `in ${o.daysUntil} days`}</span>
                </button>
                <button onClick={() => setWaOccasion(o)} disabled={!o.phone}
                  className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold disabled:opacity-40">
                  <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Did they buy? A follow-up whose customer has since bought in Lightspeed. One tap to close
          it as won; "not this one" is remembered so the same sale is not asked about again. */}
      {matches.length > 0 && (
        <div className="mb-4 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4">
          <div className="flex items-center gap-2 mb-2">
            <CheckCircle className="w-4 h-4 text-emerald-600" />
            <h2 className="font-bold text-slate-900 text-sm">Did they buy? <span className="font-normal text-slate-500">· {matches.length}</span></h2>
          </div>
          <div className="space-y-3">
            {matches.slice(0, 5).map(m => (
              <div key={m.caseId} className="bg-white rounded-xl border border-emerald-100 p-3">
                <p className="text-sm text-slate-800">
                  <span className="font-semibold">{m.customerName ?? 'This customer'}</span> bought{' '}
                  <span className="font-semibold tabular-nums">{formatKDCompact(m.saleKd)} KD</span>{' '}
                  on {new Date(m.saleAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kuwait' })}
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {m.soldBy ? `Rung up by ${m.soldBy}` : 'In Lightspeed'}{m.receipt ? ` · receipt ${m.receipt}` : ''}
                  {m.product ? ` · you followed up about ${m.product}` : ''}
                </p>
                <div className="flex gap-2 mt-2.5">
                  <button disabled={matchBusy === m.caseId} onClick={() => void answer(m, true)}
                    className="flex-1 py-2.5 rounded-xl bg-emerald-600 text-white text-sm font-semibold disabled:opacity-50 active:scale-[0.98]">
                    Yes, mark as won
                  </button>
                  <button disabled={matchBusy === m.caseId} onClick={() => void answer(m, false)}
                    className="px-4 py-2.5 rounded-xl border border-slate-300 text-slate-600 text-sm font-semibold disabled:opacity-50">
                    Not this one
                  </button>
                </div>
              </div>
            ))}
          </div>
          {matches.length > 5 && <p className="text-[11px] text-slate-400 mt-2">{matches.length - 5} more after these.</p>}
        </div>
      )}

      {/* Sales so far this month — the reason the board is worth working.
          Deliberately not a sixth KPI tile: those count the follow-up list,
          this counts what has actually been sold. */}
      {monthSales && (
        <div className="mb-4 rounded-2xl bg-brand-700 text-white px-4 py-3 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-wider text-white/60 leading-none">
              {format(new Date(), 'MMMM')} so far
            </p>
            <p className="text-sm font-medium mt-1 truncate">
              {canSeeEveryone ? (staffFilter || 'All staff') : 'Your sales'}
            </p>
          </div>
          <div className="text-right shrink-0">
            <p className="text-2xl font-bold leading-none tabular-nums">
              {formatKDCompact(monthSales.kd)} <span className="text-sm font-semibold text-white/70">KD</span>
            </p>
            <p className="text-[11px] text-white/60 mt-1">
              {monthSales.count} {monthSales.count === 1 ? 'sale' : 'sales'} · {syncedLabel(monthSales.asOf)}
            </p>
          </div>
        </div>
      )}

      {/* KPI tiles */}
      <div className="flex gap-2 overflow-x-auto pb-1 -mx-4 px-4 lg:mx-0 lg:px-0 mb-4 scrollbar-none">
        {[
          { label: 'Total Open', value: String(scoped.length), color: 'bg-slate-100 text-slate-700' },
          { label: 'Overdue', value: String(overdue), color: overdue > 0 ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-400' },
          { label: 'Due Today', value: String(dueToday), color: dueToday > 0 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-400' },
          { label: 'Top Brand', value: topBrand, color: 'bg-brand-50 text-brand-700' },
          { label: 'Top Type', value: topProductType, color: 'bg-indigo-50 text-indigo-700' },
        ].map(({ label, value, color }) => (
          <div key={label} className={`${color} rounded-2xl px-4 py-3 text-center shrink-0 min-w-[88px] max-w-[130px]`}>
            <div className="font-bold text-sm leading-none truncate">{value}</div>
            <div className="text-[11px] font-medium mt-1 opacity-70 leading-tight">{label}</div>
          </div>
        ))}
      </div>

      {/* Filters — one button; the choices open beneath it. Four selects and
          two toggles filled the top of the page for a list of eight. */}
      {(() => {
        const active = [staffFilter, brandFilter, productTypeFilter, urgencyFilter].filter(Boolean).length
          + (showAnalytics ? 1 : 0) + (groupByBrand ? 1 : 0);
        return (
          <div className="mb-4">
            <div className="flex items-center gap-2">
              <button onClick={() => setFiltersOpen(v => !v)} aria-expanded={filtersOpen}
                className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-semibold transition-colors ${active ? 'bg-brand-700 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                <Filter className="w-4 h-4" /> Filter{active ? ` · ${active}` : ''}
                <ChevronDown className={`w-4 h-4 transition-transform ${filtersOpen ? 'rotate-180' : ''}`} />
              </button>
              {active > 0 && (
                <button onClick={() => { setStaffFilter(''); setBrandFilter(''); setProductTypeFilter(''); setUrgencyFilter(''); setShowAnalytics(false); setGroupByBrand(false); }}
                  className="text-sm font-semibold text-slate-500 px-2 py-2">Clear</button>
              )}
              <span className="ml-auto text-xs text-slate-500">{filtered.length} shown</span>
            </div>
            {filtersOpen && (
              <div className="flex flex-wrap gap-2 mt-3 p-3 rounded-2xl bg-slate-50 border border-slate-100">
        {canSeeEveryone && (
          <div className="flex items-center gap-2 flex-1 min-w-[130px]">
                        <select value={staffFilter} onChange={e => setStaffFilter(e.target.value)} className="input py-1.5 text-sm flex-1 min-w-0">
              <option value="">All staff</option>
              {settings?.staffRoster.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
        )}
        {availableBrands.length > 0 && (
          <select value={brandFilter} onChange={e => setBrandFilter(e.target.value)} className="input py-1.5 text-sm flex-1 min-w-[110px]">
            <option value="">All brands</option>
            {availableBrands.map(b => <option key={b} value={b}>{b}</option>)}
          </select>
        )}
        {availableProductTypes.length > 0 && (
          <select value={productTypeFilter} onChange={e => setProductTypeFilter(e.target.value)} className="input py-1.5 text-sm flex-1 min-w-[110px]">
            <option value="">All types</option>
            {availableProductTypes.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        )}
        <select value={urgencyFilter} onChange={e => setUrgencyFilter(e.target.value)} className="input py-1.5 text-sm flex-1 min-w-[110px]">
          <option value="">All status</option>
          <option value="overdue">Overdue</option>
          <option value="today">Due today</option>
          <option value="stale">No next date</option>
          <option value="upcoming">Upcoming</option>
        </select>
        {scoped.length > 0 && (
          <button
            onClick={() => setShowAnalytics(v => !v)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors ${showAnalytics ? 'bg-brand-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
          >
            <BarChart2 className="w-3.5 h-3.5" /> Analytics
          </button>
        )}
        {scoped.length > 0 && (
          <button
            onClick={() => setGroupByBrand(v => !v)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors ${groupByBrand ? 'bg-brand-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
          >
            Group by brand
          </button>
        )}
      </div>
            )}
          </div>
        );
      })()}

      {/* Analytics panel */}
      {showAnalytics && (
        <div className="card p-4 mb-5 space-y-5">
          {brandCounts.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-3">By Brand</p>
              <div className="space-y-1">
                {brandCounts.slice(0, 10).map(([brand, count]) => (
                  <AnalyticsBar
                    key={brand}
                    label={brand}
                    count={count}
                    max={brandCounts[0][1]}
                    color="bg-brand-600"
                    onClick={() => setBrandFilter(brandFilter === brand ? '' : brand)}
                    active={brandFilter === brand}
                  />
                ))}
              </div>
            </div>
          )}

          {productTypeCounts.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-3">By Product Type</p>
              <div className="space-y-1">
                {productTypeCounts.map(([type, count]) => (
                  <AnalyticsBar
                    key={type}
                    label={type}
                    count={count}
                    max={productTypeCounts[0][1]}
                    color="bg-indigo-500"
                    onClick={() => setProductTypeFilter(productTypeFilter === type ? '' : type)}
                    active={productTypeFilter === type}
                  />
                ))}
              </div>
            </div>
          )}

          {demandSignals.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-3 flex items-center gap-1.5">
                <TrendingUp className="w-3 h-3" /> Demand Signals
              </p>
              <div className="space-y-2">
                {demandSignals.map(([brand, count]) => (
                  <div key={brand} className="flex items-center gap-2 bg-rose-50 rounded-xl px-3 py-2.5">
                    <span className="font-semibold text-slate-800 text-sm truncate flex-1">{brand}</span>
                    <span className="text-rose-600 font-bold text-sm shrink-0">{count}×</span>
                    <span className="text-slate-400 text-xs shrink-0">open — unmet demand</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* List */}
      {missingDsrName ? (
        <div className="text-center py-16 px-6 text-slate-500">
          <ShieldAlert className="w-12 h-12 mx-auto mb-3 text-amber-400" />
          <p className="font-medium text-slate-700">Your DSR name isn&rsquo;t set yet.</p>
          <p className="text-sm mt-1 max-w-xs mx-auto">
            Until it is, this account can&rsquo;t be matched to your follow-ups. Ask an
            owner to set it on your account under Settings &rarr; Team Access.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-16 text-slate-400">
          <CheckCircle className="w-12 h-12 mx-auto mb-3 opacity-30" />
          <p className="font-medium">No open follow-ups.</p>
          <p className="text-sm">All caught up!</p>
        </div>
      ) : (
        <>
          {/* Desktop table */}
          <div className="hidden lg:block card overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100">
                  {['Status', 'Customer', 'Product', 'Staff', 'Action', 'Callback', 'Channel', 'Requirement', ''].map(h => (
                    <th key={h} className="text-left py-3 px-4 text-xs font-semibold text-slate-400 uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groupedFollowUps.map(([brand, items]) => (
                  <Fragment key={brand}>
                    {groupByBrand && (
                      <tr className="bg-slate-50 border-b border-slate-200">
                        <td colSpan={9} className="py-1.5 px-4 text-xs font-bold text-slate-600 uppercase tracking-wide">
                          {brand}<span className="ml-2 font-normal text-slate-400 normal-case">{items.length} open</span>
                        </td>
                      </tr>
                    )}
                    {items.map(c => <FollowUpTableRow key={c.id} case_={c} onAction={openAction} hints={stockHints.get(c.id!)} />)}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <div className="lg:hidden space-y-3">
            {groupedFollowUps.map(([brand, items]) => (
              <div key={brand} className="space-y-3">
                {groupByBrand && (
                  <p className="text-xs font-bold text-slate-500 uppercase tracking-wide pt-2">
                    {brand} <span className="font-normal text-slate-400 normal-case">({items.length})</span>
                  </p>
                )}
                {items.map(c => <FollowUpRow key={c.id} case_={c} onAction={openAction} hints={stockHints.get(c.id!)} />)}
              </div>
            ))}
          </div>
        </>
      )}

      <Modal
        open={!!actionCase && !!actionType}
        onClose={() => { setActionCase(null); setActionType(null); }}
        title={actionType === 'contacted' ? 'Mark Contacted' : actionType === 'won' ? 'Close — Won' : actionType === 'lost' ? 'Close — Lost' : 'No Response'}
        size="sm"
        footer={<>
          <button onClick={() => { setActionCase(null); setActionType(null); }} className="btn-ghost" disabled={saving}>Cancel</button>
          <button onClick={handleAction} className="btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Confirm'}</button>
        </>}
      >
        <div className="space-y-4">
          {actionCase && (
            <div className="bg-slate-50 rounded-xl p-3 text-sm space-y-0.5">
              <p className="font-semibold text-slate-800">{actionCase.product}</p>
              <p className="text-slate-500">{actionCase.customerName} · {actionCase.staff}</p>
              {actionCase.notes && (
                <p className="text-slate-600 italic text-xs leading-snug">"{actionCase.notes}"</p>
              )}
            </div>
          )}
          {actionType === 'contacted' && (
            <div>
              <label className="label">Bump callback to</label>
              <input type="date" value={actionBumpDate} onChange={e => setActionBumpDate(e.target.value)} className="input" />
              <p className="text-xs text-slate-400 mt-1">Leave as today if no new date promised.</p>
            </div>
          )}
          {(actionType === 'won' || actionType === 'lost') && (
            <div>
              <label className="label">Closed date</label>
              <input type="date" value={actionClosedDate} max={format(new Date(), 'yyyy-MM-dd')}
                onChange={e => setActionClosedDate(e.target.value)} className="input" />
              <p className="text-xs text-slate-400 mt-1">Defaults to today — pick an earlier date for a sale that closed before it was updated here.</p>
            </div>
          )}
          {actionType === 'won' && (
            <div>
              <label className="label">Sale Amount (KD)</label>
              <div className="relative">
                <input value={actionAmount} onChange={e => setActionAmount(e.target.value)} type="number" step="0.001" min="0" placeholder="0.000" className="input pr-12" />
                <span className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 text-sm">KD</span>
              </div>
            </div>
          )}
          {actionType === 'lost' && (
            <div>
              <label className="label">Lost Reason</label>
              <select value={actionLostReason} onChange={e => setActionLostReason(e.target.value)} className="input">
                <option value="">— Select —</option>
                {settings?.lostReasons.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>
          )}
          {actionType === 'no_response' && (
            <p className="text-slate-600 text-sm">Customer will be marked as "No Response" and removed from the active tracker.</p>
          )}
        </div>
      </Modal>

      {/* Edit details — the same editor Today's Log uses, so one case is
          corrected the same way wherever it is opened from. */}
      {waCase && waCase.customerId && (
        <WhatsAppSheet
          target={{ customerId: waCase.customerId, name: waCase.customerName ?? null, phone: waCase.contact ? (normalizePhone(waCase.contact) ?? null) : null }}
          caseId={waCase.id} product={waCase.product} defaultTemplate="interested_followup"
          onClose={() => setWaCase(null)} />
      )}
      {waOccasion && (
        <WhatsAppSheet
          target={{ customerId: waOccasion.customerId, name: waOccasion.name, phone: waOccasion.phone }}
          defaultTemplate={waOccasion.kind === 'birthday' ? 'birthday' : 'anniversary'}
          onClose={() => setWaOccasion(null)} />
      )}
      <Modal
        open={!!editCase}
        onClose={() => setEditCase(null)}
        title="Edit Follow-up"
        size="lg"
      >
        {editCase && (
          <QuickEntryEdit
            case_={editCase}
            onDone={() => { setEditCase(null); showToast('Follow-up updated.', 'success'); load(); }}
            onCancel={() => setEditCase(null)}
          />
        )}
      </Modal>

      {/* New follow-up — the same required fields Quick Entry asks for */}
      <Modal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        title="New Follow-up"
        size="lg"
        footer={
          <>
            <button onClick={() => setNewOpen(false)} className="btn-ghost" disabled={nfSaving}>Cancel</button>
            <button onClick={saveNew} className="btn-primary" disabled={nfSaving}>{nfSaving ? 'Saving…' : 'Add Follow-up'}</button>
          </>
        }
      >
        <div className="space-y-4">
          {canSeeEveryone && (
            <div>
              <label className="label">Staff</label>
              <select value={nf.staff} onChange={e => setField('staff', e.target.value)} className="input">
                <option value="">— Select —</option>
                {settings?.staffRoster.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              {nfErrors.staff && <p className="text-xs text-rose-600 mt-1">{nfErrors.staff}</p>}
            </div>
          )}
          {!activeOutlet && (
            <div>
              <label className="label">Outlet</label>
              <select value={nf.outlet} onChange={e => setField('outlet', e.target.value)} className="input">
                <option value="">— Select —</option>
                {settings?.outlets.map(o => <option key={o} value={o}>{o}</option>)}
              </select>
              {nfErrors.outlet && <p className="text-xs text-rose-600 mt-1">{nfErrors.outlet}</p>}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">Brand</label>
              <select value={nf.brand} onChange={e => setField('brand', e.target.value)} className="input">
                <option value="">— Select —</option>
                {brands.filter(b => b.is_active).map(b => <option key={b.id} value={b.name}>{b.name}</option>)}
              </select>
              {nfErrors.brand && <p className="text-xs text-rose-600 mt-1">{nfErrors.brand}</p>}
            </div>
            <div>
              <label className="label">Type</label>
              <select value={nf.productType} onChange={e => setField('productType', e.target.value as ProductType)} className="input">
                {PRODUCT_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
          </div>

          <div>
            <label className="label">Model / reference <span className="text-slate-400 font-normal">(optional)</span></label>
            <input value={nf.product} onChange={e => setField('product', e.target.value)} className="input" placeholder="e.g. Submariner 41mm" />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">Customer <span className="text-slate-400 font-normal">(optional)</span></label>
              <input value={nf.customerName} onChange={e => setField('customerName', e.target.value)} className="input" />
            </div>
            <div>
              <label className="label">Contact</label>
              <input value={nf.contact} onChange={e => setField('contact', e.target.value)} className="input" inputMode="tel" placeholder="Phone" />
              {nfErrors.contact && <p className="text-xs text-rose-600 mt-1">{nfErrors.contact}</p>}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">Action</label>
              <select value={nf.followUpAction} onChange={e => setField('followUpAction', e.target.value)} className="input">
                <option value="">— Select —</option>
                {settings?.followUpActions.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
              {nfErrors.followUpAction && <p className="text-xs text-rose-600 mt-1">{nfErrors.followUpAction}</p>}
            </div>
            <div>
              <label className="label">Channel <span className="text-slate-400 font-normal">(optional)</span></label>
              <select value={nf.channel} onChange={e => setField('channel', e.target.value)} className="input">
                <option value="">— Select —</option>
                {settings?.channels.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>

          <div>
            <label className="label">Call back on</label>
            <input type="date" value={nf.promisedCallback} onChange={e => setField('promisedCallback', e.target.value)} className="input" />
            {nfErrors.promisedCallback && <p className="text-xs text-rose-600 mt-1">{nfErrors.promisedCallback}</p>}
          </div>

          <div>
            <label className="label">What the customer needs</label>
            <textarea value={nf.notes} onChange={e => setField('notes', e.target.value)} rows={3} className="input resize-none" placeholder="Wants it in rose gold, will decide after the weekend…" />
            {nfErrors.notes && <p className="text-xs text-rose-600 mt-1">{nfErrors.notes}</p>}
          </div>
        </div>
      </Modal>
    </div>
  );
}

function AnalyticsBar({ label, count, max, color, onClick, active }: {
  label: string; count: number; max: number; color: string;
  onClick?: () => void; active?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full flex items-center gap-3 rounded-xl px-2 py-1.5 transition-colors text-left ${onClick ? 'hover:bg-slate-50' : 'cursor-default'} ${active ? 'bg-brand-50' : ''}`}
    >
      <span className="text-sm text-slate-700 w-32 truncate shrink-0">{label}</span>
      <div className="flex-1 bg-slate-100 rounded-full h-1.5">
        <div
          className={`${color} h-1.5 rounded-full transition-all duration-300`}
          style={{ width: `${Math.max(4, (count / max) * 100)}%` }}
        />
      </div>
      <span className="text-xs font-semibold text-slate-500 w-4 text-right shrink-0">{count}</span>
    </button>
  );
}

/* Dates in words. The card used to carry only the case number, whose date part
   ("20261112-004") nobody reads as a date, and never said when the call was
   due or how late it is. */
const dayMs = 86_400_000;
const longDate = (d: string) => format(new Date(d + 'T12:00:00'), 'd MMM yyyy');
function daysFromToday(d: string): number {
  return Math.round((Date.parse(d + 'T12:00:00Z') - Date.parse(todayKuwait() + 'T12:00:00Z')) / dayMs);
}
function callbackWords(c: Case): { text: string; late: boolean } | null {
  if (!c.promisedCallback) return null;
  const n = daysFromToday(c.promisedCallback);
  const when = format(new Date(c.promisedCallback + 'T12:00:00'), 'd MMM');
  if (n < 0) return { text: `Call back ${when} · ${-n} ${n === -1 ? 'day' : 'days'} late`, late: true };
  if (n === 0) return { text: 'Call back today', late: false };
  return { text: `Call back ${when} · in ${n} ${n === 1 ? 'day' : 'days'}`, late: false };
}

/* What the customer asked for leads the card. The brand alone ("Dennison")
   says little; the note ("Want mop mini diamond") is the reason to call. */
function requestTitle(c: Case): string {
  return c.notes?.trim() || c.product || c.brand || 'Follow-up';
}

/* A hint, never a promise: the wish is free text and Lightspeed's names do
   not carry strap widths, so it says "may be" and names what to check. */
function StockHintLine({ hints }: { hints?: StockHint[] }) {
  if (!hints?.length) return null;
  return (
    <div className="mt-2 flex items-start gap-1.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-100 rounded-lg px-2 py-1.5">
      <PackageCheck className="w-3.5 h-3.5 mt-px shrink-0" />
      <span>
        <strong>May be in stock, check:</strong>{' '}
        {hints.map((h, i) => <span key={h.name}>{i > 0 && '; '}{h.name} <span className="text-emerald-700/80">({h.outlets})</span></span>)}
      </span>
    </div>
  );
}

function FollowUpTableRow({ case_: c, onAction, hints }: { case_: Case; onAction: (c: Case, type: FollowUpAction) => void; hints?: StockHint[] }) {
  const urgency = followUpUrgency(c);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState({ top: 0, right: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);

  const urgencyLabel = {
    overdue: { text: 'Overdue', class: 'text-rose-700 bg-rose-100' },
    today: { text: 'Due Today', class: 'text-amber-700 bg-amber-100' },
    upcoming: { text: c.promisedCallback ? format(new Date(c.promisedCallback + 'T12:00:00'), 'd MMM') : 'No date', class: 'text-slate-500 bg-slate-100' },
    stale: { text: 'No next date', class: 'text-violet-700 bg-violet-100' },
  };
  const label = urgencyLabel[urgency];
  const cb = callbackWords(c);

  function openMenu() {
    if (btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      setMenuPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right });
    }
    setMenuOpen(true);
  }

  const actions = [
    { icon: <CheckCircle className="w-4 h-4" />, label: 'Closed — Won', color: 'text-emerald-700', type: 'won' as const },
    { icon: <XCircle className="w-4 h-4" />, label: 'Closed — Lost', color: 'text-rose-600', type: 'lost' as const },
    { icon: <UserX className="w-4 h-4" />, label: 'No Response', color: 'text-slate-500', type: 'no_response' as const },
    { icon: <Pencil className="w-4 h-4" />, label: 'Edit Details', color: 'text-slate-600', type: 'edit' as const },
  ];

  return (
    <tr className="border-b border-slate-50 hover:bg-slate-25 group">
      <td className="py-3 px-4">
        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${label.class}`}>{label.text}</span>
      </td>
      <td className="py-3 px-4">
        <p className="font-medium text-slate-800 text-sm">{c.customerName || <span className="text-slate-400">—</span>}</p>
        {c.contact && <p className="text-xs text-slate-400">{c.contact}</p>}
      </td>
      <td className="py-3 px-4 max-w-[180px]">
        <p className="font-semibold text-slate-900 text-sm truncate" title={c.product}>{c.product}</p>
        <p className="text-xs text-slate-500">Logged {longDate(c.dateLogged)}</p>
      </td>
      <td className="py-3 px-4 text-sm font-medium text-brand-700">{c.staff}</td>
      <td className="py-3 px-4 text-sm text-slate-600">{c.followUpAction || '—'}</td>
      <td className="py-3 px-4 text-sm text-slate-600">
        {c.promisedCallback ? longDate(c.promisedCallback) : '—'}
        {cb && cb.late && <p className="text-xs font-semibold text-rose-700">{-daysFromToday(c.promisedCallback!)} days late</p>}
      </td>
      <td className="py-3 px-4 text-sm text-slate-500">
        {c.channel ? (
          <span className="flex items-center gap-1">
            {c.channel === 'WhatsApp' ? <MessageCircle className="w-3.5 h-3.5" /> : <Phone className="w-3.5 h-3.5" />}
            {c.channel}
          </span>
        ) : '—'}
      </td>
      <td className="py-3 px-4 text-sm text-slate-600 max-w-[280px]">
        {c.notes
          ? <span className="break-words leading-snug font-medium text-slate-800">{c.notes}</span>
          : <span className="text-slate-300">—</span>}
        <StockHintLine hints={hints} />
      </td>
      <td className="py-3 px-4 whitespace-nowrap">
        <div className="flex items-center gap-1.5">
        <button onClick={() => onAction(c, 'whatsapp')} title="WhatsApp" aria-label="WhatsApp"
          className="p-1.5 rounded-lg text-emerald-700 bg-emerald-50 hover:bg-emerald-100"><MessageCircle className="w-4 h-4" /></button>
        <button onClick={() => onAction(c, 'contacted')} title="Mark contacted" aria-label="Mark contacted"
          className="p-1.5 rounded-lg text-slate-700 bg-slate-100 hover:bg-slate-200"><Phone className="w-4 h-4" /></button>
        <button ref={btnRef} onClick={openMenu}
          className="flex items-center gap-1 text-xs font-semibold text-brand-700 bg-brand-50 px-3 py-1.5 rounded-lg hover:bg-brand-100 transition-colors">
          More <ChevronDown className="w-3 h-3" />
        </button>
        </div>
        {menuOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
            <div
              className="fixed z-50 bg-white rounded-2xl shadow-xl border border-slate-100 py-2 min-w-[180px]"
              style={{ top: menuPos.top, right: menuPos.right }}
            >
              {actions.map(item => (
                <button key={item.type} onClick={() => { setMenuOpen(false); onAction(c, item.type); }}
                  className={`w-full flex items-center gap-3 px-4 py-3 text-sm font-medium ${item.color} hover:bg-slate-50 transition-colors`}>
                  {item.icon} {item.label}
                </button>
              ))}
            </div>
          </>
        )}
      </td>
    </tr>
  );
}

function FollowUpRow({ case_: c, onAction, hints }: { case_: Case; onAction: (c: Case, type: FollowUpAction) => void; hints?: StockHint[] }) {
  const urgency = followUpUrgency(c);
  const [sheetOpen, setSheetOpen] = useState(false);
  /* Red means late. An undated follow-up needs a decision, not an alarm, so
     it gets its own colour rather than borrowing the alarm. */
  const urgencyStyles = { overdue: 'border-rose-200 bg-rose-50', today: 'border-amber-200 bg-amber-50', upcoming: 'border-slate-100 bg-white', stale: 'border-violet-200 bg-violet-50' };
  const urgencyLabel = {
    overdue: { text: 'Overdue', class: 'text-rose-600 bg-rose-100' },
    today: { text: 'Due today', class: 'text-amber-700 bg-amber-100' },
    upcoming: { text: c.promisedCallback ? format(new Date(c.promisedCallback + 'T12:00:00'), 'd MMM') : 'No date', class: 'text-slate-500 bg-slate-100' },
    stale: { text: 'No next date', class: 'text-violet-700 bg-violet-100' },
  };
  const label = urgencyLabel[urgency];
  const cb = callbackWords(c);

  // WhatsApp and Mark contacted sit on the card itself; the rest are here.
  const sheetActions = [
    { icon: <Pencil className="w-5 h-5" />, label: 'Edit Details', color: 'text-slate-800', type: 'edit' as const },
    { icon: <CheckCircle className="w-5 h-5" />, label: 'Closed — Won', color: 'text-emerald-700', type: 'won' as const },
    { icon: <XCircle className="w-5 h-5" />, label: 'Closed — Lost', color: 'text-rose-600', type: 'lost' as const },
    { icon: <UserX className="w-5 h-5" />, label: 'No Response', color: 'text-slate-400', type: 'no_response' as const },
  ];

  return (
    <>
      <div className={`rounded-2xl border-2 p-4 ${urgencyStyles[urgency]}`}>
        <div className="flex items-center gap-2 flex-wrap mb-1.5">
          <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${label.class}`}>{label.text}</span>
          {cb && <span className={`text-xs ${cb.late ? 'font-semibold text-rose-700' : 'text-slate-600'}`}>{cb.text}</span>}
        </div>
        <p className="font-semibold text-slate-900 text-[15px] leading-snug">{requestTitle(c)}</p>
        <p className="text-xs text-slate-600 mt-1">
          {c.customerName && <><strong className="text-slate-800">{c.customerName}</strong> · </>}
          {c.notes?.trim() && c.product && <>{c.product} · </>}
          <span className="text-brand-700 font-medium">{c.staff}</span>
        </p>
        <div className="flex flex-col gap-0.5 mt-1 text-xs text-slate-500">
          <span>Logged {longDate(c.dateLogged)}{c.lastContactDate && <> · last contact {format(new Date(c.lastContactDate + 'T12:00:00'), 'd MMM yyyy')}</>}</span>
          {(c.followUpAction || c.channel) && <span>{[c.followUpAction, c.channel].filter(Boolean).join(' · ')}</span>}
        </div>
        <StockHintLine hints={hints} />
        <div className="flex gap-2 mt-3">
          <button onClick={() => onAction(c, 'whatsapp')}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-emerald-600 text-white text-sm font-semibold active:bg-emerald-700 touch-manipulation">
            <MessageCircle className="w-4 h-4" /> WhatsApp
          </button>
          <button onClick={() => onAction(c, 'contacted')}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-white border-2 border-slate-200 text-slate-800 text-sm font-semibold active:bg-slate-50 touch-manipulation">
            <Phone className="w-4 h-4" /> Contacted
          </button>
          <button onClick={() => setSheetOpen(true)} aria-label="More actions"
            className="shrink-0 flex items-center justify-center px-3 py-2.5 rounded-xl bg-white border-2 border-slate-200 text-slate-700 active:bg-slate-50 touch-manipulation">
            <MoreHorizontal className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Bottom sheet */}
      {sheetOpen && (
        <>
          <div className="fixed inset-0 z-50 bg-black/40" onClick={() => setSheetOpen(false)} />
          <div className="fixed bottom-0 left-0 right-0 z-50 bg-white rounded-t-3xl shadow-2xl">
            {/* Handle */}
            <div className="w-10 h-1 bg-slate-200 rounded-full mx-auto mt-3 mb-1" />
            {/* Case context */}
            <div className="px-5 pt-2 pb-3 border-b border-slate-100">
              <p className="font-semibold text-slate-900 text-sm truncate">{requestTitle(c)}</p>
              <p className="text-xs text-slate-400 mt-0.5">{c.customerName ? `${c.customerName} · ` : ''}{c.staff} · {c.caseId}</p>
              {c.notes?.trim() && c.product && <p className="text-xs text-slate-500 mt-1">{c.product}</p>}
            </div>
            {/* Action rows */}
            <div className="px-4 pt-2">
              {sheetActions.map((item, i) => (
                <button
                  key={item.type}
                  onClick={() => { setSheetOpen(false); onAction(c, item.type); }}
                  className={`w-full flex items-center gap-4 px-2 py-4 text-[15px] font-semibold ${item.color} active:bg-slate-50 transition-colors touch-manipulation ${i < sheetActions.length - 1 ? 'border-b border-slate-100' : ''}`}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>
            {/* Cancel */}
            <div className="px-4 pt-2 pb-8">
              <button
                onClick={() => setSheetOpen(false)}
                className="w-full py-4 text-sm font-semibold text-slate-500 bg-slate-100 rounded-2xl active:bg-slate-200 transition-colors touch-manipulation"
              >
                Cancel
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
