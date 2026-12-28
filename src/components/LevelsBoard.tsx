import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { getStaffPoints } from '../db';
import { levelFor } from '../utils/levels';
import { LevelBadge } from './LevelBadge';
import { todayKuwait } from '../shared/kuwaitTime';

interface Row { name: string; outlet: string | null; points: number }

/**
 * This month's level for every salesperson, for owners and managers.
 *
 * The roster is the people whose login is a salesperson (managers have no
 * level, by the owner's choice), named by employees.dsr_staff_name, which is
 * the name their cases carry. Someone with nothing logged this month has no
 * row in staff_points and shows at zero.
 */
export function LevelsBoard() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const today = todayKuwait();
  const monthStart = `${today.slice(0, 7)}-01`;

  useEffect(() => {
    let live = true;
    void (async () => {
      const [emp, pts] = await Promise.all([
        supabase.from('employees').select('dsr_staff_name, user_id, status, location').not('dsr_staff_name', 'is', null),
        getStaffPoints(monthStart, today),
      ]);
      const staff = (emp.data ?? []).filter(e => (e.status ?? 'Active').toLowerCase() !== 'inactive' && e.user_id);
      const roles = staff.length
        ? (await supabase.from('profiles').select('id, role').in('id', staff.map(e => e.user_id))).data ?? []
        : [];
      const roleOf = new Map(roles.map(p => [p.id as string, p.role as string]));
      const byName = new Map(pts.map(p => [p.staff, p.points]));
      const list = staff
        .filter(e => roleOf.get(e.user_id) === 'sales')
        .map(e => ({ name: e.dsr_staff_name as string, outlet: e.location as string | null, points: byName.get(e.dsr_staff_name) ?? 0 }))
        .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
      if (live) setRows(list);
    })();
    return () => { live = false; };
  }, [monthStart, today]);

  if (!rows || rows.length === 0) return null;
  const month = new Date(`${monthStart}T12:00:00`).toLocaleDateString('en-GB', { month: 'long' });

  return (
    <div className="card p-4">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="font-bold text-slate-900">Levels</h2>
        <span className="text-[11px] text-slate-400">{month} · starts from zero each month</span>
      </div>
      <ul className="divide-y divide-slate-100">
        {rows.map(r => {
          const { level, next, toNext } = levelFor(r.points);
          return (
            <li key={r.name} className="flex items-center gap-3 py-2.5">
              <LevelBadge level={level} size={30} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-slate-900 truncate">{r.name}</p>
                <p className="text-xs text-slate-500">
                  {level.name}{next ? ` · ${toNext} to ${next.name}` : ' · top level'}
                  {r.outlet && <span className="text-slate-400"> · {r.outlet}</span>}
                </p>
              </div>
              <span className="text-sm font-bold text-slate-900 tabular-nums">{r.points}<span className="text-[11px] font-medium text-slate-400"> pts</span></span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
