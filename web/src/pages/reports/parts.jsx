import { CHANNELS, day, rupees, Table, TYPES } from '../../ui.jsx';

export const MODES = { cash: 'Cash', card: 'Card', upi: 'UPI', due: 'Customer credit', online: 'Online' };
export const cell = (type, v) => (v === null || v === undefined ? '–' : type === 'money' ? rupees(v) : v);
export const signed = (type, v) => `${v > 0 ? '+' : ''}${cell(type, v)}`;
export const percentText = (r) => (r.percent === null ? (r.now ? 'New' : '–') : `${r.percent > 0 ? '+' : ''}${r.percent}%`);
export const channelName = (v) => CHANNELS[v] || v;
export const partName = (report, v) => ({ payments: MODES, channels: { ...CHANNELS, ...TYPES } }[report]?.[v] || v);
export const col = (key, label, type = 'text') => ({ key, label, type });

/** A table drawn from the same column list the CSV uses. */
export function DataTable({ columns, rows, empty = 'Nothing in these dates.', noTotals }) {
  return (
    <Table rows={rows} empty={empty} cols={columns.map((c) => ({ label: c.label, num: c.type !== 'text', get: (r) => (c.type === 'text' ? day(r[c.key]) : cell(c.type, r[c.key])) }))}
      foot={!noTotals && <tfoot><tr>{columns.map((c, i) => <td key={c.key} className={c.type === 'text' ? '' : 'num'}>{c.type === 'money' ? rupees(rows.reduce((a, r) => a + (r[c.key] || 0), 0)) : i === 0 ? 'Total' : ''}</td>)}</tr></tfoot>} />
  );
}
export function Dates({ value: [from, to], onChange, name = '' }) {
  return (
    <>
      <input type="date" aria-label={`${name} from`.trim()} value={from} max={to} onChange={(e) => e.target.value && onChange([e.target.value, to])} /><span>to</span>
      <input type="date" aria-label={`${name} to`.trim()} value={to} min={from} onChange={(e) => e.target.value && onChange([from, e.target.value])} />
    </>
  );
}
