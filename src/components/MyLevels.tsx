import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { format } from 'date-fns';
import { getStaffPoints, type StaffPoints } from '../db';
import { levelFor } from '../utils/levels';
import { LevelBadge } from './LevelBadge';
import { todayKuwait } from '../shared/kuwaitTime';

/**
 * This month's level and the badges of earlier months, on the person's own
 * page. Each month starts from zero; an earlier month's badge stays here.
 */
export function MyLevels({ salesName }: { salesName: string }) {
  const [rows, setRows] = useState<StaffPoints[] | null>(null);
  const [params] = useSearchParams();
  const ref = useRef<HTMLElement>(null);
  const today = todayKuwait();
  const thisMonth = `${today.slice(0, 7)}-01`;

  useEffect(() => {
    const [y, m] = today.split('-').map(Number);
    const from = new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10);
    void getStaffPoints(from, today).then(r => setRows(r.filter(x => x.staff === salesName)));
  }, [salesName, today]);

  // Tapping the level on the first screen opens this page at the card.
  useEffect(() => {
    if (rows && params.get('show') === 'levels') ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [rows, params]);

  if (!rows) return null;
  const current = rows.find(r => r.month === thisMonth);
  const points = current?.points ?? 0;
  const { level, next, toNext } = levelFor(points);
  const past = rows.filter(r => r.month < thisMonth).sort((a, b) => b.month.localeCompare(a.month));
  const parts: [string, number][] = current ? [
    ['Browsing', current.browsing], ['Lost opp.', current.lost], ['New follow-ups', current.interested],
    ['On-time calls', current.contacted], ['Follow-up sales', current.converted],
  ] : [];

  return (
    <section ref={ref} id="levels" className="card p-5 scroll-mt-4">
      <div className="flex items-center gap-3">
        <LevelBadge level={level} size={44} />
        <div className="min-w-0">
          <h2 className="text-base font-bold text-slate-800">{level.name}</h2>
          <p className="text-sm text-slate-600">
            {points} {points === 1 ? 'point' : 'points'} in {format(new Date(thisMonth + 'T12:00:00'), 'MMMM')}
            {next && <> · {toNext} to {next.name}</>}
          </p>
        </div>
      </div>
      {next && (
        <div className="mt-3 h-2 rounded-full bg-slate-100 overflow-hidden" aria-hidden>
          <div className="h-full bg-brand-700 rounded-full"
            style={{ width: `${Math.min(100, Math.round(((points - level.from) / (next.from - level.from)) * 100))}%` }} />
        </div>
      )}
      {parts.some(([, n]) => n > 0) && (
        <dl className="mt-3 grid grid-cols-3 sm:grid-cols-5 gap-2 text-center">
          {parts.map(([l, n]) => (
            <div key={l}><dd className="text-sm font-bold text-slate-800 tabular-nums">{n}</dd><dt className="text-[11px] text-slate-500 leading-tight">{l}</dt></div>
          ))}
        </dl>
      )}
      <p className="mt-3 text-xs text-slate-500">
        Visitor 1 (up to 10 a day) · lost opportunity with a reason 3 · new follow-up 5 · call on time 5 · follow-up sale 10.
        Closer 50 · Dealmaker 120 · Sales Legend 250. Every month starts from zero.
      </p>
      {past.length > 0 && (
        <div className="mt-4 pt-3 border-t border-slate-100">
          <p className="text-[11px] text-slate-400 uppercase tracking-wide mb-2">Earlier months</p>
          <ul className="space-y-2">
            {past.map(r => {
              const lv = levelFor(r.points).level;
              return (
                <li key={r.month} className="flex items-center gap-2 text-sm">
                  <LevelBadge level={lv} size={24} />
                  <span className="text-slate-700 w-24">{format(new Date(r.month + 'T12:00:00'), 'MMM yyyy')}</span>
                  <span className="font-semibold text-slate-800">{lv.name}</span>
                  <span className="ml-auto text-slate-500 tabular-nums">{r.points} pts</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
