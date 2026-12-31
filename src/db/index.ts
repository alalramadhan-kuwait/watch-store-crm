import { supabase } from '../lib/supabase';
import { format } from 'date-fns';
import type { Case, DayClose, AppSettings, CaseType, CaseStatus, AuditEntry, Brand, ProductType, SaleItem } from '../types';
import { STAFF_DEFAULT, LOST_REASONS_DEFAULT, FOLLOWUP_ACTIONS_DEFAULT, CHANNELS_DEFAULT } from '../types';
import { formatKD } from '../utils/formatKD';
import { shiftHours } from '../shared/workedHours';
import { scheduleFromRow, type Schedule, type ScheduleRow } from '../shared/schedule';
import { todayKuwait } from '../shared/portalRules';
import { sellingOutlets, resolveOutlet } from '../shared/outlets';
import { kuwaitDateOf as kuwaitDay } from '../shared/kuwaitTime';
import { NO_VISITORS_LINE } from '../utils/dayReport';

// ── DB row types ──────────────────────────────────────────────────────────────

interface DbCase {
  id: string;
  case_id: string;
  date_logged: string;
  time_logged: string;
  staff: string;
  outlet: string | null;
  customer_name: string | null;
  contact: string | null;
  customer_id?: string | null;
  /** Set by cases_visible when the number exists but this login may not see it. */
  contact_masked?: boolean;
  contact_declined?: boolean;
  interaction_at?: string;
  case_type: string;
  brand: string | null;
  product_type: string | null;
  product: string;
  amount_kd: number | null;
  lost_reason: string | null;
  follow_up_action: string | null;
  promised_callback: string | null;
  last_contact_date: string | null;
  channel: string | null;
  browsing_tags: string[] | null;
  notes: string | null;
  visitor_count: number;
  status: string;
  day_locked: boolean;
  linked_case_id: string | null;
  audit_log: AuditEntry[];
  deleted: boolean;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
}

interface DbSettings {
  id: string;
  staff_roster: string[];
  lost_reasons: string[];
  follow_up_actions: string[];
  channels: string[];
  outlets: string[];
  manager_pin: string;
}

interface DbDayClose {
  id: string;
  date: string;
  outlet: string;
  closed_at: string;
  closed_by: string;
  report_summary: string | null;
  auto_closed: boolean;
}

interface DbBrand {
  id: string;
  name: string;
  is_active: boolean;
  sort_order: number;
}

interface DbSaleItem {
  id: string;
  case_id: string;
  brand: string | null;
  product_type: string | null;
  product: string | null;
  quantity: number;
  amount_kd: number;
  sort_order: number;
}

// ── Mappers ───────────────────────────────────────────────────────────────────

function saleItemFromDb(row: DbSaleItem): SaleItem {
  return {
    id: row.id,
    brand: row.brand ?? undefined,
    productType: row.product_type as ProductType ?? undefined,
    product: row.product ?? undefined,
    quantity: row.quantity,
    amountKD: row.amount_kd,
    sortOrder: row.sort_order,
  };
}

function caseFromDb(row: DbCase & { sale_items?: DbSaleItem[] }): Case {
  return {
    id: row.id,
    caseId: row.case_id,
    dateLogged: row.date_logged,
    timeLogged: row.time_logged,
    staff: row.staff,
    outlet: row.outlet ?? undefined,
    customerName: row.customer_name ?? undefined,
    contact: row.contact ?? undefined,
    contactMasked: row.contact_masked ?? false,
    contactDeclined: row.contact_declined ?? false,
    interactionAt: row.interaction_at ?? undefined,
    customerId: row.customer_id ?? undefined,
    caseType: row.case_type as CaseType,
    brand: row.brand ?? undefined,
    productType: row.product_type as ProductType ?? undefined,
    product: row.product,
    amountKD: row.amount_kd ?? undefined,
    lostReason: row.lost_reason ?? undefined,
    followUpAction: row.follow_up_action ?? undefined,
    promisedCallback: row.promised_callback ?? undefined,
    lastContactDate: row.last_contact_date ?? undefined,
    channel: row.channel ?? undefined,
    browsingTags: row.browsing_tags ?? undefined,
    notes: row.notes ?? undefined,
    visitorCount: row.visitor_count ?? 1,
    status: row.status as CaseStatus,
    dayLocked: row.day_locked,
    linkedCaseId: row.linked_case_id ?? undefined,
    auditLog: row.audit_log ?? [],
    deleted: row.deleted,
    saleItems: row.sale_items ? row.sale_items.map(saleItemFromDb).sort((a, b) => a.sortOrder - b.sortOrder) : undefined,
  };
}

// Moved to utils/saleItems.ts so the PDF builder can share it without importing
// the Supabase client. Re-exported here so existing callers keep working.
export { getEffectiveItems } from '../utils/saleItems';

function caseToDb(c: Omit<Case, 'id'>): Omit<DbCase, 'id' | 'created_by' | 'created_at' | 'updated_by' | 'updated_at'> {
  return {
    case_id: c.caseId,
    date_logged: c.dateLogged,
    time_logged: c.timeLogged,
    staff: c.staff,
    outlet: c.outlet ?? null,
    customer_name: c.customerName ?? null,
    contact: c.contact ?? null,
    contact_declined: c.contactDeclined ?? false,
    interaction_at: c.interactionAt ?? undefined,
    case_type: c.caseType,
    brand: c.brand ?? null,
    product_type: c.productType ?? null,
    product: c.product,
    amount_kd: c.amountKD ?? null,
    lost_reason: c.lostReason ?? null,
    follow_up_action: c.followUpAction ?? null,
    promised_callback: c.promisedCallback ?? null,
    last_contact_date: c.lastContactDate ?? null,
    channel: c.channel ?? null,
    browsing_tags: c.browsingTags ?? null,
    notes: c.notes ?? null,
    visitor_count: c.visitorCount ?? 1,
    status: c.status,
    day_locked: c.dayLocked,
    linked_case_id: c.linkedCaseId ?? null,
    audit_log: c.auditLog,
    deleted: c.deleted ?? false,
  };
}

function settingsFromDb(row: DbSettings): AppSettings {
  return {
    id: row.id,
    staffRoster: row.staff_roster,
    lostReasons: row.lost_reasons,
    followUpActions: row.follow_up_actions,
    channels: row.channels,
    outlets: row.outlets ?? ['Avenues', 'TimeGallery'],
    managerPin: row.manager_pin,
  };
}

// ── Brands ────────────────────────────────────────────────────────────────────

export async function getBrands(): Promise<Brand[]> {
  const [{ data: brandsData }, { data: usageData }] = await Promise.all([
    supabase.from('brands').select('*').order('sort_order', { ascending: true }),
    supabase.from('cases_visible').select('brand').not('brand', 'is', null).eq('deleted', false),
  ]);

  const counts: Record<string, number> = {};
  for (const row of usageData ?? []) {
    if (row.brand) counts[row.brand] = (counts[row.brand] || 0) + 1;
  }

  return ((brandsData ?? []) as DbBrand[])
    .map(b => ({ ...b, usageCount: counts[b.name] || 0 }))
    .sort((a, b) => (b.usageCount! - a.usageCount!) || (a.sort_order - b.sort_order));
}

export async function getAllBrands(): Promise<Brand[]> {
  const { data } = await supabase.from('brands').select('*').order('sort_order', { ascending: true });
  return (data ?? []) as Brand[];
}

export async function addBrand(name: string): Promise<void> {
  await supabase.from('brands').insert({ name });
}

export async function toggleBrand(id: string, is_active: boolean): Promise<void> {
  await supabase.from('brands').update({ is_active, updated_at: new Date().toISOString() }).eq('id', id);
}

export async function renameBrand(id: string, name: string): Promise<void> {
  await supabase.from('brands').update({ name, updated_at: new Date().toISOString() }).eq('id', id);
}

export async function deleteBrand(id: string): Promise<void> {
  await supabase.from('brands').delete().eq('id', id);
}

// ── Shared reads ──────────────────────────────────────────────────────────────

/* A few reads are asked for by nearly every screen and change a few times a
   year: the settings row and the staff directory. Opening the Team tab used
   to fetch the directory six times over, and every tab fetched the settings
   again. One answer is now shared by everybody who asks within a minute,
   and callers asking at the same moment share the one request in flight.

   Only a good answer is kept. A failed read falls back to defaults or an empty
   list, as it always has, and the next caller asks the database again rather
   than being handed the failure for a minute. What is handed out is shared, so
   callers treat it as read-only — none of them changes it. */
const SHARED_READ_MS = 60_000;

interface SharedRead<T> {
  (): Promise<T>;
  forget: () => void;
}

function sharedRead<T>(load: () => Promise<{ value: T; keep: boolean }>): SharedRead<T> {
  let entry: { at: number; promise: Promise<T> } | null = null;
  const read = (() => {
    if (entry && Date.now() - entry.at < SHARED_READ_MS) return entry.promise;
    const mine: { at: number; promise: Promise<T> } = {
      at: Date.now(),
      promise: load().then(
        ({ value, keep }) => { if (!keep && entry === mine) entry = null; return value; },
        (err) => { if (entry === mine) entry = null; throw err; },
      ),
    };
    entry = mine;
    return mine.promise;
  }) as SharedRead<T>;
  read.forget = () => { entry = null; };
  return read;
}

/** Drop every shared read. Called when the person signed in changes, so one
 *  login never sees what was fetched under another's permissions. */
export function forgetSharedReads(): void {
  readSettings.forget();
  readTeamDirectory.forget();
}

// ── Settings ──────────────────────────────────────────────────────────────────

const readSettings = sharedRead<AppSettings>(async () => {
  const { data } = await supabase.from('settings').select('*').single();
  if (!data) {
    return {
      keep: false,
      value: {
        staffRoster: STAFF_DEFAULT,
        lostReasons: LOST_REASONS_DEFAULT,
        followUpActions: FOLLOWUP_ACTIONS_DEFAULT,
        channels: CHANNELS_DEFAULT,
        outlets: ['Avenues', 'TimeGallery'],
        managerPin: '1234',
      },
    };
  }
  return { keep: true, value: settingsFromDb(data as DbSettings) };
});

export function getSettings(): Promise<AppSettings> {
  return readSettings();
}

export async function saveSettings(updates: Partial<AppSettings>): Promise<void> {
  const { data: current } = await supabase.from('settings').select('id').single();
  if (!current) return;
  const { data: { user } } = await supabase.auth.getUser();

  const dbUpdates: Partial<DbSettings> & { updated_by?: string | null; updated_at?: string } = {
    updated_by: user?.id ?? null,
    updated_at: new Date().toISOString(),
  };
  if (updates.staffRoster !== undefined) dbUpdates.staff_roster = updates.staffRoster;
  if (updates.lostReasons !== undefined) dbUpdates.lost_reasons = updates.lostReasons;
  if (updates.followUpActions !== undefined) dbUpdates.follow_up_actions = updates.followUpActions;
  if (updates.channels !== undefined) dbUpdates.channels = updates.channels;
  if (updates.outlets !== undefined) (dbUpdates as Record<string, unknown>).outlets = updates.outlets;
  if (updates.managerPin !== undefined) dbUpdates.manager_pin = updates.managerPin;

  await supabase.from('settings').update(dbUpdates).eq('id', current.id);
  // the next screen to ask reads what was just saved, not the minute-old copy
  readSettings.forget();
}

// ── Case ID ───────────────────────────────────────────────────────────────────

export async function nextCaseId(date: string): Promise<string> {
  // DB function uses an advisory lock so concurrent calls for the same date
  // are serialised — eliminates the duplicate-key race condition entirely.
  const { data, error } = await supabase.rpc('next_case_id', { p_date: date });
  if (error) throw error;
  return data as string;
}

// ── Cases ─────────────────────────────────────────────────────────────────────

export async function getTodayCases(): Promise<Case[]> {
  const today = format(new Date(), 'yyyy-MM-dd');
  const { data } = await supabase
    .from('cases_visible')
    .select('*, sale_items(*)')
    .eq('date_logged', today)
    .eq('deleted', false)
    .order('time_logged', { ascending: true });
  return (data ?? []).map(r => caseFromDb(r as DbCase & { sale_items?: DbSaleItem[] }));
}

export async function getOpenFollowUps(): Promise<Case[]> {
  const { data } = await supabase
    .from('cases_visible')
    .select('*, sale_items(*)')
    .eq('case_type', 'Follow-up')
    .eq('status', 'Open')
    .eq('deleted', false)
    .order('promised_callback', { ascending: true });
  return (data ?? []).map(r => caseFromDb(r as DbCase & { sale_items?: DbSaleItem[] }));
}

export async function getCasesForRange(from: string, to: string): Promise<Case[]> {
  const { data, error } = await supabase
    .from('cases_visible')
    .select('*, sale_items(*)')
    .eq('deleted', false)
    .gte('date_logged', from)
    .lte('date_logged', to)
    .order('date_logged', { ascending: true })
    .order('time_logged', { ascending: true });
  // An unread month must not look like a month with nothing in it.
  if (error) throw new Error(error.message);
  return (data ?? []).map(r => caseFromDb(r as DbCase & { sale_items?: DbSaleItem[] }));
}

export async function countOpenFollowUps(): Promise<number> {
  const { count } = await supabase
    .from('cases_visible')
    .select('*', { count: 'exact', head: true })
    .eq('case_type', 'Follow-up')
    .eq('status', 'Open')
    .eq('deleted', false);
  return count ?? 0;
}

export async function insertCase(c: Omit<Case, 'id'>): Promise<Case> {
  const { data: { user } } = await supabase.auth.getUser();
  const row = {
    ...caseToDb(c),
    created_by: user?.id ?? null,
    updated_by: user?.id ?? null,
  };
  const { data, error } = await supabase.from('cases').insert(row).select().single();
  if (error) throw error;
  return caseFromDb(data as DbCase);
}

export async function insertSaleItems(caseId: string, items: Omit<SaleItem, 'id'>[]): Promise<void> {
  if (items.length === 0) return;
  const rows = items.map((item, i) => ({
    case_id: caseId,
    brand: item.brand ?? null,
    product_type: item.productType ?? null,
    product: item.product ?? null,
    quantity: item.quantity,
    amount_kd: item.amountKD,
    sort_order: item.sortOrder ?? i,
  }));
  const { error } = await supabase.from('sale_items').insert(rows);
  if (error) throw error;
}

export async function updateSaleItems(caseId: string, items: Omit<SaleItem, 'id'>[]): Promise<void> {
  // Delete existing items for this case and re-insert
  await supabase.from('sale_items').delete().eq('case_id', caseId);
  if (items.length > 0) {
    await insertSaleItems(caseId, items);
  }
}

export async function updateCase(id: string, updates: Partial<Case>): Promise<void> {
  // If this update includes a soft-delete (deleted=true), use the SECURITY DEFINER
  // RPC so it can bypass the SELECT policy that blocks setting deleted=true directly.
  if (updates.deleted === true) {
    const { error } = await supabase.rpc('admin_soft_delete_case', {
      p_case_id: id,
      p_audit_log: updates.auditLog ?? [],
    });
    if (error) throw new Error(error.message);
    return;
  }

  const { data: { user } } = await supabase.auth.getUser();
  const dbUpdates: Record<string, unknown> = { updated_by: user?.id ?? null };

  if (updates.staff !== undefined) dbUpdates.staff = updates.staff;
  if (updates.outlet !== undefined) dbUpdates.outlet = updates.outlet;
  if (updates.customerName !== undefined) dbUpdates.customer_name = updates.customerName;
  if (updates.contact !== undefined) dbUpdates.contact = updates.contact;
  if (updates.contactDeclined !== undefined) dbUpdates.contact_declined = updates.contactDeclined;
  /* The visit time moves date_logged and time_logged with it: Today is keyed
     on the date, and the list is ordered by the time. */
  if (updates.interactionAt !== undefined) {
    dbUpdates.interaction_at = updates.interactionAt;
    const d = new Date(updates.interactionAt);
    dbUpdates.date_logged = format(d, 'yyyy-MM-dd');
    dbUpdates.time_logged = format(d, 'HH:mm');
  }
  if (updates.caseType !== undefined) dbUpdates.case_type = updates.caseType;
  if (updates.brand !== undefined) dbUpdates.brand = updates.brand;
  if (updates.productType !== undefined) dbUpdates.product_type = updates.productType;
  if (updates.product !== undefined) dbUpdates.product = updates.product;
  if (updates.amountKD !== undefined) dbUpdates.amount_kd = updates.amountKD;
  if (updates.lostReason !== undefined) dbUpdates.lost_reason = updates.lostReason;
  if (updates.followUpAction !== undefined) dbUpdates.follow_up_action = updates.followUpAction;
  if (updates.promisedCallback !== undefined) dbUpdates.promised_callback = updates.promisedCallback;
  if (updates.lastContactDate !== undefined) dbUpdates.last_contact_date = updates.lastContactDate;
  if (updates.channel !== undefined) dbUpdates.channel = updates.channel;
  if (updates.browsingTags !== undefined) dbUpdates.browsing_tags = updates.browsingTags;
  if (updates.notes !== undefined) dbUpdates.notes = updates.notes;
  if (updates.visitorCount !== undefined) dbUpdates.visitor_count = updates.visitorCount;
  if (updates.status !== undefined) dbUpdates.status = updates.status;
  if (updates.dayLocked !== undefined) dbUpdates.day_locked = updates.dayLocked;
  if (updates.linkedCaseId !== undefined) dbUpdates.linked_case_id = updates.linkedCaseId;
  if (updates.auditLog !== undefined) dbUpdates.audit_log = updates.auditLog;

  // Row-level security refuses edits to another login's same-day entries. That
  // used to vanish here; callers now hear about it.
  const { error } = await supabase.from('cases').update(dbUpdates).eq('id', id);
  if (error) throw new Error(error.message);
}

// ── Day close ─────────────────────────────────────────────────────────────────

export async function getAllDayCloses(): Promise<DayClose[]> {
  const { data } = await supabase
    .from('day_closes')
    .select('*')
    .order('date', { ascending: false })
    .order('outlet', { ascending: true });
  return (data ?? []).map(row => {
    const r = row as DbDayClose;
    return { id: r.id, date: r.date, outlet: r.outlet ?? '', closedAt: r.closed_at, closedBy: r.closed_by, reportSummary: r.report_summary ?? undefined, autoClosed: r.auto_closed };
  });
}

export async function getCasesByDate(date: string): Promise<Case[]> {
  const { data } = await supabase
    .from('cases_visible')
    .select('*, sale_items(*)')
    .eq('date_logged', date)
    .eq('deleted', false)
    .order('time_logged', { ascending: true });
  return (data ?? []).map(r => caseFromDb(r as DbCase & { sale_items?: DbSaleItem[] }));
}

export async function getDayClose(date: string, outlet = ''): Promise<DayClose | null> {
  // Match exact outlet OR a combined ('') close that covers all outlets
  const { data } = await supabase.from('day_closes').select('*').eq('date', date).in('outlet', outlet ? [outlet, ''] : ['']).order('outlet', { ascending: false }).limit(1);
  if (!data || data.length === 0) return null;
  const row = data[0] as DbDayClose;
  return { id: row.id, date: row.date, outlet: row.outlet ?? '', closedAt: row.closed_at, closedBy: row.closed_by, reportSummary: row.report_summary ?? undefined, autoClosed: row.auto_closed };
}

export async function isDayClosed(date: string, outlet = ''): Promise<boolean> {
  const close = await getDayClose(date, outlet);
  return close !== null;
}

/**
 * Visitors on a day. Sales are Lightspeed's and nobody logs the buyer as a visit any more, so
 * when the sales are the till's each one counts as at least one visitor on top of the visits
 * that were logged. Counting only the logged visits made 3 sales out of 3 logged visitors read
 * "100% conversion" when six people had walked in. When the sales are the typed ones (the till
 * could not be read) they are already among the cases, so nothing is added.
 */
export function visitorsOnDay(cases: Case[], saleCount: number, fromTill: boolean): number {
  const logged = cases.reduce((s, c) => s + (fromTill && c.caseType === 'Sale' ? 0 : (c.visitorCount ?? 1)), 0);
  return fromTill ? logged + saleCount : logged;
}

/**
 * The day's sales for the report: Lightspeed's, because that is where the sale
 * was rung up. Only when Lightspeed has none for the day — an older date from
 * before sales were read from the till, or the sync is down — do the sales typed
 * into the app stand in, and the report says which it used.
 */
async function daySales(date: string, outlet: string, cases: Case[]): Promise<{
  sales: Case[]; count: number; revenue: number | null; source: string; fromTill: boolean;
  staffSales: Record<string, { count: number; kd: number }>;
}> {
  const ls = await getStoreSales(outlet || null, date, date);
  if (ls && ls.sales > 0) {
    const staffSales: Record<string, { count: number; kd: number }> = {};
    for (const p of ls.byPerson) staffSales[p.name] = { count: p.count, kd: p.kd };
    return { sales: [], count: ls.sales, revenue: ls.revenue, staffSales, fromTill: true, source: `, Lightspeed ${syncedLabel(ls.asOf)}` };
  }
  const typed = cases.filter(c => c.caseType === 'Sale');
  const staffSales: Record<string, { count: number; kd: number }> = {};
  for (const c of typed) {
    if (!staffSales[c.staff]) staffSales[c.staff] = { count: 0, kd: 0 };
    staffSales[c.staff].count++;
    staffSales[c.staff].kd += c.amountKD || 0;
  }
  return { sales: typed, count: typed.length, revenue: typed.reduce((t, c) => t + (c.amountKD || 0), 0), staffSales, fromTill: false, source: '' };
}

export async function closeDay(date: string, closedBy: string, outlet = ''): Promise<string> {
  // Fetch cases — filter by outlet if specified
  let query = supabase.from('cases_visible').select('*').eq('date_logged', date).eq('deleted', false);
  if (outlet) query = query.eq('outlet', outlet);
  const { data: rows } = await query;
  const { data: { user } } = await supabase.auth.getUser();

  for (const row of rows ?? []) {
    // An open follow-up carries on past today — closing the day must not lock it,
    // or staff can never mark it contacted/won/lost afterwards.
    const isOpenFollowUp = row.case_type === 'Follow-up' && row.status === 'Open';
    const upd: Record<string, unknown> = { day_locked: !isOpenFollowUp, updated_by: user?.id ?? null };
    if (row.case_type === 'Sale') upd.status = 'Won';
    else if (row.case_type === 'Lost Sale') upd.status = 'Lost';
    else if (row.case_type === 'No Interaction') upd.status = 'Closed';
    await supabase.from('cases').update(upd).eq('id', row.id);
  }

  const allRows = (rows ?? []).map(r => caseFromDb(r as DbCase));
  // sales converted from an earlier follow-up are logged separately, not as today's trade
  const cases = allRows.filter(c => !(c.caseType === 'Sale' && c.linkedCaseId));
  const followups = cases.filter(c => c.caseType === 'Follow-up');
  const lost = cases.filter(c => c.caseType === 'Lost Sale');
  const noInteraction = cases.filter(c => c.caseType === 'No Interaction');
  const { sales, count: saleCount, revenue, staffSales, source, fromTill } = await daySales(date, outlet, cases);
  const interactions = saleCount + followups.length + lost.length;
  const convRate = interactions > 0 ? Math.round((saleCount / interactions) * 100) : 0;
  // Real footfall = logged visitors (groups count) plus one for each sale the till rang up
  const totalVisitors = visitorsOnDay(cases, saleCount, fromTill);
  const visitorConv = totalVisitors > 0 ? Math.round((saleCount / totalVisitors) * 100) : 0;

  const { count: openFU } = await supabase
    .from('cases_visible').select('*', { count: 'exact', head: true })
    .eq('case_type', 'Follow-up').eq('status', 'Open').eq('deleted', false);

  let topStaff = '', topKD = 0;
  for (const [name, d] of Object.entries(staffSales)) {
    if (d.kd > topKD) { topKD = d.kd; topStaff = name; }
  }

  const outletLabel = outlet ? ` — ${outlet}` : ' — All Outlets';
  const summary =
    `📊 Daily Report — ${format(new Date(date + 'T12:00:00'), 'd MMM yyyy')}${outletLabel}\n` +
    `Total Visitors: ${totalVisitors} | Interactions: ${interactions} | Browsing: ${noInteraction.length}\n` +
    `Total Sales: ${revenue === null ? '—' : formatKD(revenue) + ' KD'} (${saleCount} sale${saleCount !== 1 ? 's' : ''}${source})\n` +
    `Follow-ups: ${followups.length} | Lost: ${lost.length}\n` +
    `Conv. (interactions): ${convRate}% | Conv. (visitors): ${visitorConv}%\n` +
    (topStaff ? `Top: ${topStaff} — ${formatKD(topKD)} KD (${staffSales[topStaff].count} sales)\n` : '') +
    (allRows.length === 0 ? `${NO_VISITORS_LINE}\n` : '') +
    `Open follow-ups outstanding: ${openFU ?? 0}`;

  await supabase.from('day_closes').insert({
    date, outlet, closed_at: new Date().toISOString(), closed_by: closedBy,
    report_summary: summary, auto_closed: false, created_by: user?.id ?? null,
  });

  return summary;
}

// Rebuild and persist the stored summary for a closed day (e.g. after manager edits/deletes).
export async function rebuildDaySummary(date: string, outlet = ''): Promise<string> {
  let q = supabase.from('cases_visible').select('*').eq('date_logged', date).eq('deleted', false);
  if (outlet) q = q.eq('outlet', outlet);
  const { data: rows } = await q;
  const allRows = (rows ?? []).map(r => caseFromDb(r as DbCase));
  // sales converted from an earlier follow-up are logged separately, not as today's trade
  const cases = allRows.filter(c => !(c.caseType === 'Sale' && c.linkedCaseId));

  const followups = cases.filter(c => c.caseType === 'Follow-up');
  const lost = cases.filter(c => c.caseType === 'Lost Sale');
  const noInteraction = cases.filter(c => c.caseType === 'No Interaction');
  const { count: saleCount, revenue, staffSales, source, fromTill } = await daySales(date, outlet, cases);
  const interactions = saleCount + followups.length + lost.length;
  const convRate = interactions > 0 ? Math.round((saleCount / interactions) * 100) : 0;
  const totalVisitors = visitorsOnDay(cases, saleCount, fromTill);
  const visitorConv = totalVisitors > 0 ? Math.round((saleCount / totalVisitors) * 100) : 0;

  const { count: openFU } = await supabase
    .from('cases_visible').select('*', { count: 'exact', head: true })
    .eq('case_type', 'Follow-up').eq('status', 'Open').eq('deleted', false);

  let topStaff = '', topKD = 0;
  for (const [name, d] of Object.entries(staffSales)) {
    if (d.kd > topKD) { topKD = d.kd; topStaff = name; }
  }

  const outletSuffix = outlet ? ` — ${outlet}` : ' — All Outlets';
  const summary =
    `📊 Daily Report — ${format(new Date(date + 'T12:00:00'), 'd MMM yyyy')}${outletSuffix}\n` +
    `Total Visitors: ${totalVisitors} | Interactions: ${interactions} | Browsing: ${noInteraction.length}\n` +
    `Total Sales: ${revenue === null ? '—' : formatKD(revenue) + ' KD'} (${saleCount} sale${saleCount !== 1 ? 's' : ''}${source})\n` +
    `Follow-ups: ${followups.length} | Lost: ${lost.length}\n` +
    `Conv. (interactions): ${convRate}% | Conv. (visitors): ${visitorConv}%\n` +
    (topStaff ? `Top: ${topStaff} — ${formatKD(topKD)} KD (${staffSales[topStaff].count} sales)\n` : '') +
    (allRows.length === 0 ? `${NO_VISITORS_LINE}\n` : '') +
    `Open follow-ups outstanding: ${openFU ?? 0}`;

  let updateQ = supabase.from('day_closes').update({ report_summary: summary }).eq('date', date);
  if (outlet) updateQ = updateQ.eq('outlet', outlet);
  await updateQ;
  return summary;
}

// ── CRM customers table ───────────────────────────────────────────────────────

interface DbCustomer {
  id: string;
  contact: string;
  display_name: string | null;
  email: string | null;
  birthday: string | null;
  instagram: string | null;
  snapchat: string | null;
  twitter: string | null;
  personal_notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface CustomerRecord {
  id?: string;
  contact: string;
  displayName?: string;
  email?: string;
  birthday?: string;       // 'YYYY-MM-DD'
  instagram?: string;
  snapchat?: string;
  twitter?: string;
  personalNotes?: string;
}

function customerFromDb(row: DbCustomer): CustomerRecord {
  return {
    id: row.id,
    contact: row.contact,
    displayName: row.display_name ?? undefined,
    email: row.email ?? undefined,
    birthday: row.birthday ?? undefined,
    instagram: row.instagram ?? undefined,
    snapchat: row.snapchat ?? undefined,
    twitter: row.twitter ?? undefined,
    personalNotes: row.personal_notes ?? undefined,
  };
}

/** Fetch all customer records, keyed by contact (phone) */
export async function getCustomerRecords(): Promise<Map<string, CustomerRecord>> {
  const { data } = await supabase.from('customers').select('*');
  const map = new Map<string, CustomerRecord>();
  for (const row of (data ?? []) as DbCustomer[]) {
    map.set(row.contact, customerFromDb(row));
  }
  return map;
}

/** Create or update a customer profile (upsert by contact) */
export async function upsertCustomer(record: CustomerRecord): Promise<void> {
  const row: Record<string, unknown> = {
    contact: record.contact,
    display_name: record.displayName ?? null,
    email: record.email ?? null,
    birthday: record.birthday ?? null,
    instagram: record.instagram ?? null,
    snapchat: record.snapchat ?? null,
    twitter: record.twitter ?? null,
    personal_notes: record.personalNotes ?? null,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('customers').upsert(row, { onConflict: 'contact' });
  if (error) throw error;
}

// ── CRM cases query ───────────────────────────────────────────────────────────

/** Fetch all non-deleted cases that have a customerName or contact (for CRM view) */
export async function getAllCustomerCases(): Promise<Case[]> {
  const { data } = await supabase
    .from('cases_visible')
    .select('*, sale_items(*)')
    .eq('deleted', false)
    .or('customer_name.not.is.null,contact.not.is.null')
    .order('date_logged', { ascending: false })
    .order('time_logged', { ascending: false });
  return (data ?? []).map(r => caseFromDb(r as DbCase & { sale_items?: DbSaleItem[] }));
}

/** Update customerName and/or contact on a list of case IDs at once (used by CRM edit + merge) */
export async function bulkUpdateCustomerInfo(
  caseIds: string[],
  patch: { customerName?: string; contact?: string },
): Promise<void> {
  if (caseIds.length === 0) return;
  const dbPatch: Record<string, string | null> = {};
  if (patch.customerName !== undefined) dbPatch.customer_name = patch.customerName || null;
  if (patch.contact !== undefined) dbPatch.contact = patch.contact || null;
  await supabase.from('cases').update(dbPatch).in('id', caseIds);
}

export async function deleteFullDayReport(date: string, outlet = ''): Promise<void> {
  // Soft-delete cases for the date (filtered by outlet if specified)
  let q = supabase.from('cases_visible').select('id').eq('date_logged', date).eq('deleted', false);
  if (outlet) q = q.eq('outlet', outlet);
  const { data: rows } = await q;
  if (rows && rows.length > 0) {
    const ids = rows.map((r: { id: string }) => r.id);
    await supabase.from('cases').update({ deleted: true }).in('id', ids);
  }
  // Remove the specific day_closes record
  let delQ = supabase.from('day_closes').delete().eq('date', date);
  if (outlet !== undefined) delQ = delQ.eq('outlet', outlet);
  const { error: delErr } = await delQ;
  if (delErr) throw delErr;
}

// ── Team attendance (store manager's dashboard) ───────────────────────────────
// The DSR keys sales on a short roster name (cases.staff) while HR and
// attendance use the full legal name, so employees.dsr_staff_name joins them.
// A manager may read every attendance row (RLS `managers_read`); a salesperson
// may not, so these are only ever called from the manager dashboard.

export interface TeamMemberHR {
  employeeId: string;
  fullName: string;
  rosterName: string;   // cases.staff
  location: string | null;
  /** Weekdays they are due in, 0 = Sunday … 6 = Saturday. Mirrors whichever
   *  dated schedule is in force today. */
  expectedDays: number[];
  shiftStart: string | null;
  shiftEnd: string | null;
  /** Every dated schedule they have had, so a past day is judged on its own terms. */
  schedules: Schedule[];
}

export interface AttendanceDay {
  rosterName: string;
  date: string;         // yyyy-mm-dd, Kuwait time
  clockIn: string | null;
  clockOut: string | null;
  isLate: boolean;
  justified: boolean;
  location: string | null;
  hours: number | null; // null while someone is still clocked in
}

export interface LeaveDay {
  rosterName: string;
  start: string;
  end: string;
  type: string;
}

/** Everyone on the shop roster who has an HR record. Shared for a minute
 *  (see sharedRead): the attendance and leave readers below each need it to
 *  turn names into roster names, and the home page asks for all three at once. */
export function getTeamDirectory(): Promise<TeamMemberHR[]> {
  return readTeamDirectory();
}

const readTeamDirectory = sharedRead<TeamMemberHR[]>(async () => {
  /* Schedules are fetched alongside the roster because a past day must be
     judged against the schedule in force on that day. The columns on the
     employee row only ever mirror today's, so on their own they would re-judge
     last month against this month's roster. */
  const [{ data, error }, { data: schedRows, error: schedError }] = await Promise.all([
    supabase
      .from('employees')
      .select('id, full_name, dsr_staff_name, location, expected_days, shift_start, shift_end')
      .eq('status', 'Active')
      .not('dsr_staff_name', 'is', null),
    supabase
      .from('employee_schedules')
      .select('id, employee_id, effective_from, effective_to, working_days, shift_start, shift_end, grace_minutes, note'),
  ]);

  const byEmployee = new Map<string, Schedule[]>();
  for (const row of (schedRows ?? []) as ScheduleRow[]) {
    const list = byEmployee.get(row.employee_id) ?? [];
    list.push(scheduleFromRow(row));
    byEmployee.set(row.employee_id, list);
  }

  const value = (data ?? []).map(r => ({
    employeeId: r.id as string,
    fullName: r.full_name as string,
    rosterName: r.dsr_staff_name as string,
    location: (r.location as string) ?? null,
    // Sat–Thu when the column has never been touched, which is the shops' week.
    expectedDays: ((r as { expected_days?: number[] }).expected_days ?? [0, 1, 2, 3, 4, 6]).map(Number),
    shiftStart: ((r as { shift_start?: string }).shift_start ?? null),
    shiftEnd: ((r as { shift_end?: string }).shift_end ?? null),
    schedules: byEmployee.get(r.id as string) ?? [],
  }));
  return { value, keep: !error && !schedError };
});

/** Kuwait-local yyyy-mm-dd for a timestamp. The shops are all in one timezone. */

/** Attendance for one month, keyed by roster name. `to` is exclusive. */
export async function getTeamAttendance(from: string, to: string): Promise<AttendanceDay[]> {
  const [{ data: rows }, team] = await Promise.all([
    supabase.from('attendance_records')
      .select('employee_name, user_id, clock_in, clock_out, is_late, justified, location')
      .gte('clock_in', `${from}T00:00:00+03:00`)
      .lt('clock_in', `${to}T00:00:00+03:00`),
    getTeamDirectory(),
  ]);
  const byFullName = new Map(team.map(t => [t.fullName.trim().toLowerCase(), t.rosterName]));
  const out: AttendanceDay[] = [];
  for (const r of rows ?? []) {
    const roster = byFullName.get(String(r.employee_name ?? '').trim().toLowerCase());
    if (!roster) continue; // office staff and anyone not on the shop roster
    const inTs = r.clock_in as string;
    const outTs = (r.clock_out as string) ?? null;
    out.push({
      rosterName: roster,
      date: kuwaitDay(inTs),
      clockIn: inTs,
      clockOut: outTs,
      isLate: !!r.is_late,
      justified: !!r.justified,
      location: (r.location as string) ?? null,
      hours: shiftHours({ clockIn: inTs, clockOut: outTs }).hours,
    });
  }
  return out;
}

/** Approved leave overlapping a month, so absences on the calendar are explained. */
export async function getTeamLeave(from: string, to: string): Promise<LeaveDay[]> {
  const [{ data: rows }, team] = await Promise.all([
    supabase.from('leave_records')
      .select('employee_id, leave_start, leave_end, leave_type, approval_status')
      .eq('approval_status', 'Approved')
      .lte('leave_start', to)
      .gte('leave_end', from),
    getTeamDirectory(),
  ]);
  const byId = new Map(team.map(t => [t.employeeId, t.rosterName]));
  const out: LeaveDay[] = [];
  for (const r of rows ?? []) {
    const roster = byId.get(r.employee_id as string);
    if (!roster) continue;
    out.push({
      rosterName: roster,
      start: r.leave_start as string,
      end: r.leave_end as string,
      type: (r.leave_type as string) ?? 'Annual',
    });
  }
  return out;
}

// ── Customers, from the counter ───────────────────────────────────────────────

export interface PhoneLookup {
  valid: boolean;
  e164?: string;
  known: boolean;
  /** True when this login may see the customer (Stage B). Absent when unknown. */
  mine?: boolean;
  customer_id?: string;
  name?: string | null;
  visits?: number;
  last_visit?: string | null;
  last_purchase?: string | null;
  open_followups?: number;
  birthday?: string | null;
}

/** What we know about a number being typed. The database decides how much to say. */
export async function lookupCustomerByPhone(phone: string): Promise<PhoneLookup> {
  const { data, error } = await supabase.rpc('customer_by_phone', { p_phone: phone });
  if (error) throw new Error(error.message);
  return (data ?? { valid: false, known: false }) as PhoneLookup;
}

/** A new customer record for a number nobody has logged before. No RETURNING:
 *  the shared device may insert but is not allowed to read customers back. */
export async function createCustomer(contact: string, displayName?: string): Promise<void> {
  const { error } = await supabase.from('customers').insert({ contact, display_name: displayName?.trim() || null });
  if (error && !/duplicate|unique/i.test(error.message)) throw new Error(error.message);
}

/** Online and WhatsApp sell too, but they are not a shop: they sit beside the shop totals, never inside them. */
export interface ChannelSales { code: string; name: string; sales: number; revenue: number | null }

export interface LightspeedToday { sales: number; revenue: number; scope: string | null; as_of: string | null; channels?: ChannelSales[] }

/**
 * Sales for a shop and a range of days, straight from Lightspeed.
 *
 * Staff used to type every sale in as well as ringing it up, so the same sale
 * was entered twice and the typed copy was the one that went missing: over 30
 * days Lightspeed held about a fifth more sales than the app did. Everything
 * that reports sales now reads them here. `revenue` is null on the shared shop
 * phone, which never shows takings. `asOf` is when the sales sync last ran, so a
 * screen can say how fresh the figure is.
 */
export interface StoreSales {
  sales: number; revenue: number | null; asOf: string | null;
  byPerson: { name: string; count: number; kd: number }[];
  /** With no shop chosen, `sales` and `revenue` are the shops only; Online and WhatsApp are listed here. */
  channels: ChannelSales[];
}
export async function getStoreSales(outlet: string | null, from: string, to: string): Promise<StoreSales | null> {
  const { data, error } = await supabase.rpc('store_day_sales', { p_outlet: outlet || null, p_from: from, p_to: to });
  if (error || !data) return null;
  const d = data as { sales: number; revenue: number | null; as_of: string | null; by_person: { name: string; count: number; kd: number }[]; channels?: ChannelSales[] };
  return {
    sales: Number(d.sales ?? 0), revenue: d.revenue == null ? null : Number(d.revenue), asOf: d.as_of ?? null,
    byPerson: (d.by_person ?? []).map(p => ({ name: p.name, count: Number(p.count), kd: Number(p.kd) })),
    channels: (d.channels ?? []).map(c => ({ code: c.code, name: c.name, sales: Number(c.sales), revenue: c.revenue == null ? null : Number(c.revenue) })),
  };
}

/** "synced 14:20" — when Lightspeed's sales were last read. */
export function syncedLabel(asOf: string | null | undefined): string {
  if (!asOf) return 'not synced yet';
  return `synced ${new Date(asOf).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kuwait' })}`;
}

// ── Follow-ups that look like they have bought ───────────────────────────────

export interface FollowUpSaleMatch {
  caseId: string; customerName: string | null; product: string | null; followedUpOn: string;
  saleId: string; saleAt: string; saleKd: number; soldBy: string | null; receipt: string | null;
}
export async function getFollowUpSaleMatches(): Promise<FollowUpSaleMatch[]> {
  const { data, error } = await supabase.rpc('follow_up_sale_matches');
  if (error) return [];
  return ((data ?? []) as Record<string, unknown>[]).map(r => ({
    caseId: r.case_id as string, customerName: (r.customer_name as string | null) ?? null, product: (r.product as string | null) ?? null,
    followedUpOn: r.followed_up_on as string, saleId: r.sale_id as string, saleAt: r.sale_at as string,
    saleKd: Number(r.sale_kd ?? 0), soldBy: (r.sold_by as string | null) ?? null, receipt: (r.receipt as string | null) ?? null,
  }));
}
/** A person's level points for one month (see utils/levels). */
export interface StaffPoints {
  month: string; staff: string; points: number;
  browsing: number; lost: number; interested: number; contacted: number; converted: number;
}
/** Monthly points between two dates. A salesperson gets only their own rows; owners and managers everyone. */
export async function getStaffPoints(from: string, to: string): Promise<StaffPoints[]> {
  const { data, error } = await supabase.rpc('staff_points', { p_from: from, p_to: to });
  if (error) return [];
  return (data ?? []) as StaffPoints[];
}

/** An item in stock that shares words with what a follow-up's customer asked for. */
export interface StockHint { name: string; outlets: string; stock: number }
/**
 * Open follow-ups whose wish may be in stock, keyed by case row id. A hint to
 * check, never a confirmed match: the wish is free text and strap widths are
 * not in Lightspeed's item names. Row-level security limits it to the
 * follow-ups this login can see.
 */
export async function getFollowUpStockHints(): Promise<Map<string, StockHint[]>> {
  const { data, error } = await supabase.rpc('follow_up_stock_hints');
  if (error) return new Map();
  return new Map(((data ?? []) as { case_id: string; items: StockHint[] }[]).map(r => [r.case_id, r.items ?? []]));
}
/** One tap: yes marks the follow-up Won; no remembers the answer so it is not asked again. */
export async function answerFollowUpSale(caseId: string, saleId: string, bought: boolean): Promise<void> {
  const { error } = await supabase.rpc('answer_follow_up_sale', { p_case: caseId, p_sale: saleId, p_bought: bought });
  if (error) throw new Error(error.message);
}

/** Today's till figures for an outlet, limited by what this login may see. */
export async function getLightspeedToday(outlet?: string | null): Promise<LightspeedToday> {
  const { data, error } = await supabase.rpc('lightspeed_today', { p_outlet: outlet ?? null });
  if (error) throw new Error(error.message);
  return (data ?? { sales: 0, revenue: 0, scope: null, as_of: null }) as LightspeedToday;
}

/**
 * The whole shop's day so far, for a salesperson standing in it. lightspeed_today reads the sales
 * table, which shows a seller only the sales credited to them; this is the count the day report
 * prints, so the screen and the report agree before the day is closed.
 */
export async function getShopToday(outlet: string): Promise<LightspeedToday | null> {
  const day = todayKuwait();
  const s = await getStoreSales(outlet, day, day);
  if (!s) return null;
  return { sales: s.sales, revenue: s.revenue ?? 0, scope: resolveOutlet(outlet), as_of: s.asOf, channels: [] };
}

/** One sale as the till rang it up, for the card and the list behind "Latest sale". */
export interface TillSale {
  id: string; at: string; receipt: string | null; kd: number; scope: string | null; isReturn: boolean;
  /** The salesman credited with the sale. Null when the till login is nobody's (shared or a channel). */
  soldBy: string | null; customer: string | null; payments: string[]; note: string | null;
  items: { name: string | null; brand: string | null; qty: number; kd: number }[];
}
const TILL_COUNTS = ['CLOSED', 'ONACCOUNT_CLOSED', 'LAYBY_CLOSED', 'PICKED_UP_CLOSED', 'DISPATCHED_CLOSED', 'ONACCOUNT', 'LAYBY'];

/**
 * Today's sales behind the till figure, newest first. Same day and same statuses as
 * lightspeed_today, so the list adds up to the number above it. The database decides
 * what this login may read; a seller sees the shop sales credited to them.
 *
 * "Sold by" follows the same rule the credits do: the salesperson on the sale line when
 * the line has one, otherwise the till login, and only when that Lightspeed user is an
 * employee (a shared login or a channel account is nobody).
 */
export async function getTillSales(scope: string | null, date: string = todayKuwait()): Promise<TillSale[]> {
  let q = supabase.from('lightspeed_sales')
    .select('id,sale_date,receipt_number,invoice_number,total_price_incl,scope_code,return_for,user_id,customer_id,payments,note')
    .eq('sale_day', date).in('status', TILL_COUNTS).order('sale_date', { ascending: false }).limit(100);
  q = scope ? q.eq('scope_code', scope) : q.in('scope_code', sellingOutlets().filter(o => o.kind === 'physical').map(o => o.code));
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Record<string, unknown>[];
  if (!rows.length) return [];
  const ids = rows.map(r => r.id as string);
  const cids = [...new Set(rows.map(r => r.customer_id as string | null).filter((x): x is string => !!x))];
  const it = await supabase.from('lightspeed_sale_items')
    .select('sale_id,name,brand,sku,quantity,price_total,sequence,salesperson_id').in('sale_id', ids).order('sequence');
  const itemRows = (it.data ?? []) as Record<string, unknown>[];
  const uids = [...new Set([
    ...rows.map(r => r.user_id as string | null), ...itemRows.map(r => r.salesperson_id as string | null),
  ].filter((x): x is string => !!x))];
  const [us, cu] = await Promise.all([
    uids.length ? supabase.from('lightspeed_users').select('lightspeed_user_id,display_name,kind').in('lightspeed_user_id', uids) : Promise.resolve({ data: [] }),
    cids.length ? supabase.from('lightspeed_customers').select('id,name,first_name,last_name').in('id', cids) : Promise.resolve({ data: [] }),
  ]);
  const who = new Map(((us.data ?? []) as Record<string, string>[]).filter(u => u.kind === 'employee').map(u => [u.lightspeed_user_id, u.display_name]));
  const cust = new Map(((cu.data ?? []) as Record<string, string | null>[]).map(c => [c.id as string, (c.name || [c.first_name, c.last_name].filter(Boolean).join(' ')) || null]));
  const items = new Map<string, TillSale['items']>();
  const lineSeller = new Map<string, string>();
  for (const r of itemRows) {
    const sid = r.sale_id as string;
    const list = items.get(sid) ?? [];
    list.push({ name: (r.name as string | null) || null, brand: (r.brand as string | null) ?? null, qty: Number(r.quantity ?? 1), kd: Number(r.price_total ?? 0) });
    items.set(sid, list);
    const by = r.salesperson_id ? who.get(r.salesperson_id as string) : undefined;
    if (by && !lineSeller.has(sid)) lineSeller.set(sid, by);
  }
  return rows.map(r => ({
    id: r.id as string, at: r.sale_date as string, receipt: (r.receipt_number ?? r.invoice_number ?? null) as string | null,
    kd: Number(r.total_price_incl ?? 0), scope: (r.scope_code as string | null) ?? null, isReturn: !!r.return_for,
    soldBy: lineSeller.get(r.id as string) ?? (r.user_id ? (who.get(r.user_id as string) ?? null) : null),
    customer: r.customer_id ? (cust.get(r.customer_id as string) ?? null) : null,
    payments: ((r.payments as { name?: string; amount?: number }[] | null) ?? []).map(p => p.name ? `${p.name}${p.amount != null ? ` ${formatKD(Number(p.amount))}` : ''}` : '').filter(Boolean),
    note: (r.note as string | null) || null,
    items: items.get(r.id as string) ?? [],
  }));
}

/**
 * The shop's sales behind getShopToday, read the way the day report reads them: whoever rang them
 * up, and without the customer or how they paid.
 */
export async function getShopTillSales(outlet: string, date: string = todayKuwait()): Promise<TillSale[]> {
  const list = await getDaySaleList(outlet, date);
  return list.map(s => ({
    id: s.id, at: s.at, receipt: s.receipt, kd: s.kd ?? 0, scope: s.scope, isReturn: s.isReturn, soldBy: s.soldBy,
    customer: null, payments: [], note: null,
    items: s.items.map(i => ({ name: i.name, brand: i.brand, qty: i.qty, kd: i.kd ?? 0 })),
  }));
}

/** Whether a typed Manual Sale has turned up in Lightspeed (same outlet, same amount, within hours). */
export interface ManualSaleCheck { matched: boolean; receipt: string | null; loggedAt: string }
export async function getManualSaleChecks(): Promise<Record<string, ManualSaleCheck>> {
  const { data, error } = await supabase.rpc('manual_sale_checks', { p_date: null });
  if (error) return {};
  const out: Record<string, ManualSaleCheck> = {};
  for (const r of (data ?? []) as Record<string, unknown>[]) {
    out[r.case_uuid as string] = { matched: !!r.matched, receipt: (r.receipt as string | null) ?? null, loggedAt: r.logged_at as string };
  }
  return out;
}

/** One of the outlet's sales on the day report. `kd` is null on the shared shop login, which never shows takings. */
export interface ReportSale {
  id: string; at: string; receipt: string | null; kd: number | null; scope: string | null; isReturn: boolean;
  soldBy: string | null; items: { name: string | null; brand: string | null; qty: number; kd: number | null }[];
}

/**
 * Every counted sale of the day for the outlet (or all shops), whoever rang it. The report is the outlet's,
 * not the signed-in person's, so this reads through a database function instead of the sales table, which
 * shows a salesman only his own.
 */
export async function getDaySaleList(outlet: string | null, date: string): Promise<ReportSale[]> {
  const { data, error } = await supabase.rpc('store_day_sale_list', { p_outlet: outlet || null, p_date: date });
  if (error) throw new Error(error.message);
  type Row = { id: string; at: string; receipt: string | null; kd: number | null; scope: string | null; is_return: boolean; sold_by: string | null;
    items: { name: string | null; brand: string | null; qty: number; kd: number | null }[] };
  return ((data ?? []) as Row[]).map(r => ({
    id: r.id, at: r.at, receipt: r.receipt, kd: r.kd == null ? null : Number(r.kd), scope: r.scope, isReturn: !!r.is_return, soldBy: r.sold_by,
    items: (r.items ?? []).map(i => ({ name: i.name, brand: i.brand, qty: Number(i.qty ?? 1), kd: i.kd == null ? null : Number(i.kd) })),
  }));
}

/**
 * Everything the PDF needs from the till for one day: the figures the tiles and Close Day use,
 * the shops side by side when no shop is chosen, and each sale of the outlet.
 */
export interface ReportTill {
  count: number; revenue: number | null; asOf: string | null;
  byPerson: { name: string; count: number; kd: number }[];
  /** With no shop chosen: each shop's own sales. Empty when one shop was chosen. */
  byOutlet: { code: string; name: string; count: number; kd: number | null }[];
  /** Online and WhatsApp, listed apart because no shop rang them up. */
  channels: ChannelSales[];
  /** Every counted sale of the day, or null when the list could not be read or does not add up to the count. */
  sales: ReportSale[] | null;
}
export async function getReportTill(date: string, outlet: string | null): Promise<ReportTill | null> {
  const ls = await getStoreSales(outlet || null, date, date);
  if (!ls || ls.sales === 0) return null;
  const shopsToList = outlet ? [] : sellingOutlets().filter(o => o.kind === 'physical');
  const parts = await Promise.all(shopsToList.map(async o => ({ o, s: await getStoreSales(o.code, date, date) })));
  const byOutlet = parts
    .filter(p => p.s && p.s.sales > 0)
    .map(p => ({ code: p.o.code, name: p.o.displayName, count: p.s!.sales, kd: p.s!.revenue }));
  const list = await getDaySaleList(outlet, date).catch(() => null);
  const complete = !!list && list.filter(x => !x.isReturn).length === ls.sales;
  return { count: ls.sales, revenue: ls.revenue, asOf: ls.asOf, byPerson: ls.byPerson, byOutlet, channels: ls.channels, sales: complete ? list : null };
}

// ── Home: where you are, who is due, what is coming up ───────────────────────

/**
 * Record that somebody moved to another shop mid-day.
 *
 * The database links it to the open shift and works out who from the login;
 * on the shared device the selected salesperson is named instead. Only a real
 * move is logged — the manager flipping between shops to read their figures is
 * a view, not a journey, and is not sent here.
 */
export async function logOutletChange(to: string, from: string | null, employeeId?: string | null): Promise<void> {
  const { error } = await supabase.rpc('log_outlet_change', {
    p_to_outlet: to, p_from_outlet: from, p_employee: employeeId ?? null,
  });
  if (error) throw new Error(error.message);
}

export interface Occasion {
  customerId: string;
  name: string;
  phone: string | null;
  kind: string;
  label: string;
  date: string;
  daysUntil: number;
  /** The year it first happened, when known — a 40th birthday reads differently. */
  year: number | null;
}

/** Birthdays and anniversaries in the next `days`, for the customers this login may see. */
export async function getUpcomingOccasions(days = 7): Promise<Occasion[]> {
  const { data, error } = await supabase.rpc('upcoming_occasions', { p_days: days });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { customer_id: string; kind: string; label: string; occasion_date: string; days_until: number; occasion_year: number | null }[];
  if (rows.length === 0) return [];
  const ids = Array.from(new Set(rows.map(r => r.customer_id)));
  const { data: people } = await supabase.from('customers')
    .select('id, display_name, contact, phone_e164').in('id', ids);
  const byId = new Map((people ?? []).map(p => [p.id as string, p as { display_name: string | null; contact: string | null; phone_e164: string | null }]));
  return rows.map(r => {
    const p = byId.get(r.customer_id);
    return {
      customerId: r.customer_id,
      name: p?.display_name?.trim() || p?.contact || 'Customer',
      phone: p?.phone_e164 ?? p?.contact ?? null,
      kind: r.kind, label: r.label, date: r.occasion_date, daysUntil: r.days_until, year: r.occasion_year,
    };
  }).sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name));
}

export interface MyShift { id: string; clockIn: string; clockOut: string | null; location: string | null }

/** This login's own shifts since the start of today (Kuwait), oldest first. */
export async function getMyShiftsToday(userId: string): Promise<MyShift[]> {
  const startOfToday = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuwait' }) + 'T00:00:00+03:00');
  const { data } = await supabase.from('attendance_records')
    .select('id, clock_in, clock_out, location')
    .eq('user_id', userId)
    .gte('clock_in', startOfToday.toISOString())
    .order('clock_in', { ascending: true });
  return (data ?? []).map(r => ({ id: r.id as string, clockIn: r.clock_in as string, clockOut: (r.clock_out as string | null) ?? null, location: (r.location as string | null) ?? null }));
}

/**
 * Roster name → employee id, for the shared shop phone.
 *
 * The shared login may not read the employees table, but it must be able to
 * say which salesperson moved shops or sent a WhatsApp. This is the one
 * question the database answers it: the names it already shows in "Served by",
 * and the id that goes with each.
 */
export async function getRosterEmployees(): Promise<Map<string, string>> {
  const { data, error } = await supabase.rpc('roster_employees');
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as { employee_id: string; staff_name: string }[]).map(r => [r.staff_name, r.employee_id]));
}

// ── Customers: the list, the profile, and what may be changed ────────────────
// Everything here goes through customer_list() and customer_profile(), which
// run under the caller's own rules: a salesperson gets their customers, a
// manager the shop's, the owner everyone. The phone never filters.

export interface CustomerListRow {
  id: string; name: string; contact: string; phoneE164: string | null; isVip: boolean;
  responsibleEmployeeId: string | null; responsible: string | null; mine: boolean;
  visits: number; lastVisit: string | null; openFollowups: number;
  purchases: number; purchasesKD: number; lastPurchase: string | null;
  nextOccasion: string | null; nextOccasionLabel: string | null; nextOccasionDays: number | null;
}

export async function getCustomerList(): Promise<CustomerListRow[]> {
  /* The API returns at most 1,000 rows a request and the owner may see about nine
     thousand customers, so read the list a page at a time. Reading only the first
     request left Occasions empty while Home counted three, and made a search
     reach only a ninth of the customers. customer_list() is ordered by id so the
     pages do not overlap.
     The function works out the whole list for every page it is asked for, about
     a second each, so asking for the pages one after another kept the owner
     waiting nine seconds. The first page also says how many rows there are, and
     the rest are asked for together and put back in page order. */
  const PAGE = 1000;
  type Row = Record<string, unknown>;
  const readPage = async (from: number): Promise<Row[]> => {
    const { data, error } = await supabase.rpc('customer_list').range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    return (data ?? []) as Row[];
  };

  const first = await supabase.rpc('customer_list', undefined, { count: 'exact' }).range(0, PAGE - 1);
  if (first.error) throw new Error(first.error.message);
  const all: Row[] = [...((first.data ?? []) as Row[])];

  if (all.length === PAGE && first.count == null) {
    // no count came back: read on one page at a time, as before
    for (let from = PAGE; ; from += PAGE) {
      const page = await readPage(from);
      all.push(...page);
      if (page.length < PAGE) break;
    }
  } else if (all.length === PAGE) {
    const rest: number[] = [];
    for (let from = PAGE; from < first.count!; from += PAGE) rest.push(from);
    for (const page of await Promise.all(rest.map(readPage))) all.push(...page);
  }
  return all.map(r => ({
    id: r.id as string, name: r.name as string, contact: r.contact as string, phoneE164: (r.phone_e164 as string | null) ?? null,
    isVip: !!r.is_vip, responsibleEmployeeId: (r.responsible_employee_id as string | null) ?? null,
    responsible: (r.responsible as string | null) ?? null, mine: !!r.mine,
    visits: Number(r.visits ?? 0), lastVisit: (r.last_visit as string | null) ?? null, openFollowups: Number(r.open_followups ?? 0),
    purchases: Number(r.purchases ?? 0), purchasesKD: Number(r.purchases_kd ?? 0), lastPurchase: (r.last_purchase as string | null) ?? null,
    nextOccasion: (r.next_occasion as string | null) ?? null, nextOccasionLabel: (r.next_occasion_label as string | null) ?? null,
    nextOccasionDays: r.next_occasion_days == null ? null : Number(r.next_occasion_days),
  }));
}

export interface CustomerCore {
  id: string; contact: string; phone_e164: string | null; display_name: string | null; email: string | null;
  birthday: string | null; anniversary: string | null; instagram: string | null; snapchat: string | null; twitter: string | null;
  personal_notes: string | null; is_vip: boolean | null; customer_type: string | null; preferred_brands: string[] | null;
  responsible_employee_id: string | null; created_at: string;
}
export interface ProfileVisit {
  id: string; case_id: string; at: string; staff: string; outlet: string | null; case_type: string; brand: string | null;
  product: string; amount_kd: number | null; status: string; notes: string | null; promised_callback: string | null;
  lost_reason: string | null; follow_up_action: string | null;
}
export interface ProfilePurchase {
  id: string; at: string; outlet: string | null; total: number; status: string; is_return: boolean; receipt: string | null;
  salesperson: string | null; items: { name: string | null; brand: string | null; sku: string | null; qty: number; total: number }[] | null;
}
export interface ProfileHandoff { at: string; template: string; lang: string; by: string | null; shared: boolean }
export interface ProfileOccasion { id: number; label: string; month: number; day: number; year: number | null }
export interface CustomerProfile {
  customer: CustomerCore; responsible: string | null; mine: boolean;
  knownBy: { name: string | null; source: string; last_at: string }[];
  visits: ProfileVisit[]; purchases: ProfilePurchase[]; handoffs: ProfileHandoff[]; occasions: ProfileOccasion[];
  contactChanges: { at: string; from: string; to: string }[];
}

export async function getCustomerProfile(id: string): Promise<CustomerProfile | null> {
  const { data, error } = await supabase.rpc('customer_profile', { p_customer: id });
  if (error) throw new Error(error.message);
  if (!data) return null;
  const d = data as Record<string, unknown>;
  return {
    customer: d.customer as CustomerCore, responsible: (d.responsible as string | null) ?? null, mine: !!d.mine,
    knownBy: (d.known_by as CustomerProfile['knownBy']) ?? [], visits: (d.visits as ProfileVisit[]) ?? [],
    purchases: (d.purchases as ProfilePurchase[]) ?? [], handoffs: (d.handoffs as ProfileHandoff[]) ?? [],
    occasions: (d.occasions as ProfileOccasion[]) ?? [], contactChanges: (d.contact_changes as CustomerProfile['contactChanges']) ?? [],
  };
}

// ── Customers by brand ───────────────────────────────────────────────────────
// What each customer bought (Lightspeed sale lines) or asked about (a follow-up or lost sale
// logged with a brand), worked out by the database under the caller's own rules, as
// customer_list() is: a salesperson reaches only their own customers.

export interface BrandCount { brand: string; bought: number; asked: number; kd: number; skeleton: string }

export async function getBrandCounts(): Promise<BrandCount[]> {
  const { data, error } = await supabase.rpc('customer_brand_counts');
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map(r => ({
    brand: r.brand as string, bought: Number(r.bought ?? 0), asked: Number(r.asked ?? 0),
    kd: Number(r.kd ?? 0), skeleton: (r.skeleton as string) ?? '',
  }));
}

export interface BrandCustomer {
  customerId: string; pieces: number; kd: number; lastBought: string | null; models: string[];
  askedAt: string | null; lastWhatsApp: string | null;
}

/** The customers for one brand, read a page at a time (a big brand passes the 1,000-row page). */
export async function getBrandCustomers(brand: string): Promise<BrandCustomer[]> {
  const PAGE = 1000;
  const all: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.rpc('brand_customers', { p_brand: brand }).range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as Record<string, unknown>[];
    all.push(...page);
    if (page.length < PAGE) break;
  }
  return all.map(r => ({
    customerId: r.customer_id as string, pieces: Number(r.pieces ?? 0), kd: Number(r.kd ?? 0),
    lastBought: (r.last_bought as string | null) ?? null, models: (r.models as string[] | null) ?? [],
    askedAt: (r.asked_at as string | null) ?? null, lastWhatsApp: (r.last_whatsapp as string | null) ?? null,
  }));
}

/** A name reduced to its consonant sounds, the database's own rule, so دنيسون finds Dennison. */
export async function nameSkeleton(text: string): Promise<string> {
  const { data, error } = await supabase.rpc('name_skeleton', { p_text: text });
  if (error) throw new Error(error.message);
  return (data as string | null) ?? '';
}

export interface CustomerDetailsPatch {
  displayName?: string; email?: string; birthday?: string | null; anniversary?: string | null;
  personalNotes?: string; isVip?: boolean; preferredBrands?: string[]; instagram?: string;
}

/** The details that are ours to keep: name, dates, notes. Never the number — see updateCustomerPhone. */
export async function updateCustomerDetails(id: string, patch: CustomerDetailsPatch): Promise<void> {
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.displayName !== undefined) row.display_name = patch.displayName.trim() || null;
  if (patch.email !== undefined) row.email = patch.email.trim() || null;
  if (patch.birthday !== undefined) row.birthday = patch.birthday || null;
  if (patch.anniversary !== undefined) row.anniversary = patch.anniversary || null;
  if (patch.personalNotes !== undefined) row.personal_notes = patch.personalNotes.trim() || null;
  if (patch.isVip !== undefined) row.is_vip = patch.isVip;
  if (patch.preferredBrands !== undefined) row.preferred_brands = patch.preferredBrands;
  if (patch.instagram !== undefined) row.instagram = patch.instagram.trim() || null;
  const { error } = await supabase.from('customers').update(row).eq('id', id);
  if (error) throw new Error(error.message);
}

/**
 * Change a customer's number. The database normalises it, refuses a number
 * that is not one, refuses one another customer already has, refuses to
 * change a number Lightspeed holds, and writes the audit row. Whatever it
 * says comes back as the error message, word for word.
 */
export async function updateCustomerPhone(id: string, contact: string): Promise<void> {
  const { error } = await supabase.from('customers').update({ contact: contact.trim(), updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw new Error(error.message);
}

/** Managers and admins only; the database refuses anyone else. Null takes the assignment away. */
export async function assignResponsible(id: string, employeeId: string | null): Promise<void> {
  const { error } = await supabase.from('customers').update({ responsible_employee_id: employeeId }).eq('id', id);
  if (error) throw new Error(error.message);
}

export async function addOccasion(customerId: string, label: string, month: number, day: number, year?: number | null): Promise<void> {
  const { error } = await supabase.from('customer_occasions').insert({ customer_id: customerId, label: label.trim(), month, day, year: year ?? null });
  if (error) throw new Error(error.message);
}

export async function removeOccasion(id: number): Promise<void> {
  const { error } = await supabase.from('customer_occasions').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

/** Roster name → the name an Arabic message is signed with. Empty when none is saved. */
export async function getRosterArabicNames(): Promise<Map<string, string>> {
  const { data, error } = await supabase.rpc('roster_arabic_names');
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as { staff_name: string; name_ar: string | null }[])
    .filter(r => r.name_ar).map(r => [r.staff_name, r.name_ar as string]));
}

// ── Weekly contact targets ───────────────────────────────────────────────────
// How many different customers a person opened WhatsApp for in a Saturday–Friday week
// (src/shared/weeklyTarget.ts). A salesperson gets only their own row; an owner or
// manager gets everybody's.

export interface WeekContacts { employeeId: string; staffName: string; customers: number; messages: number; target: number | null }

export async function getTeamWeekContacts(from: string, to: string): Promise<WeekContacts[]> {
  const { data, error } = await supabase.rpc('team_week_contacts', { p_from: from, p_to: to });
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map(r => ({
    employeeId: r.employee_id as string, staffName: r.staff_name as string,
    customers: Number(r.customers ?? 0), messages: Number(r.messages ?? 0),
    target: r.target_customers == null ? null : Number(r.target_customers),
  }));
}

/** null (or 0) removes the target. */
export async function setWeeklyContactTarget(employeeId: string, target: number | null): Promise<void> {
  const { error } = await supabase.rpc('set_weekly_contact_target', { p_employee: employeeId, p_target: target });
  if (error) throw new Error(error.message);
}

export interface MessageTemplate { key: string; lang: 'en' | 'ar'; title: string; body: string }

export async function getMessageTemplates(): Promise<MessageTemplate[]> {
  const { data, error } = await supabase.from('message_templates').select('key, lang, title, body').eq('active', true).order('key');
  if (error) throw new Error(error.message);
  return (data ?? []) as MessageTemplate[];
}

/**
 * Record that WhatsApp was opened for this customer with this template.
 * The database refuses it without a relationship, and on the shared phone it
 * is attributed to the salesperson named, not to the device.
 */
export async function logWhatsAppHandoff(customerId: string, templateKey: string, lang: 'en' | 'ar', employeeId?: string | null, caseId?: string | null): Promise<void> {
  const { error } = await supabase.rpc('log_whatsapp_handoff', {
    p_customer: customerId, p_template: templateKey, p_lang: lang, p_employee: employeeId ?? null, p_case: caseId ?? null,
  });
  if (error) throw new Error(error.message);
}
