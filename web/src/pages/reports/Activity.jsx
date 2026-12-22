import { useState } from 'react';
import { useData } from '../../api.js';
import { Loading, rupees, Table, today, when } from '../../ui.jsx';
import { saveCsv } from './csv.js';
import { col, Dates } from './parts.jsx';

const KINDS = { discounts: 'Discount', removed: 'Removed after sending', refunds: 'Refund', reopened: 'Bill reopened', reprints: 'Bill printed again', free: 'No charge' };
const both = (n, v) => (n ? `${n} (${rupees(v)})` : '–');
const columns = [col('when', 'When'), col('by', 'Staff'), col('type', 'Type'), col('ref', 'Bill or order'), col('what', 'Detail'), col('reason', 'Reason'), col('value', 'Value', 'money')];

export default function Activity() {
  const [dates, setDates] = useState([`${today().slice(0, 8)}01`, today()]);
  const [limit, setLimit] = useState(20);
  const [who, setWho] = useState('');
  const state = useData(`/insights/activity?from=${dates[0]}&to=${dates[1]}&limit=${limit}`);
  const save = () => saveCsv({ columns, rows: state.data.events.map((e) => ({ ...e, when: when(e.at), type: KINDS[e.kind] })) }, `activity-${dates[0]}-to-${dates[1]}`);
  return (
    <>
      <div className="row bar"><Dates value={dates} onChange={setDates} /><label className="row">Discounts from<select style={{ width: 'auto' }} value={limit} onChange={(e) => setLimit(Number(e.target.value))}>{[10, 15, 20, 30, 50, 100].map((n) => <option key={n} value={n}>{n}%</option>)}</select></label>
        <button type="button" disabled={!state.data?.events.length} onClick={save}>Download CSV</button></div>
      <p className="mute">This lists what was recorded, not why. Managers and busy staff appear more often because they approve these actions. Ask before drawing conclusions.</p>
      <Loading state={state}>{({ staff, events }) => {
        const picked = staff.some((s) => s.name === who) ? who : '';
        return <>
          <Table rows={staff} empty="Nothing to show in these dates." cols={[
            { label: 'Staff', get: (s) => s.name }, { label: 'Paid orders opened', num: true, get: (s) => s.orders }, { label: `Discounts from ${limit}%`, num: true, get: (s) => both(s.discounts, s.discountValue) }, { label: 'Removed after sending', num: true, get: (s) => both(s.removed, s.removedValue) },
            { label: 'Refunds', num: true, get: (s) => both(s.refunds, s.refundsValue) }, { label: 'Bills reopened', num: true, get: (s) => s.reopened || '–' }, { label: 'Bills printed again', num: true, get: (s) => s.reprints || '–' }, { label: 'Given free', num: true, get: (s) => both(s.free, s.freeValue) },
          ]} />
          {events.length > 0 && <>
            <div className="row bar"><h2>Details</h2><select style={{ width: 'auto' }} aria-label="Staff" value={picked} onChange={(e) => setWho(e.target.value)}><option value="">Everyone</option>{staff.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}</select></div>
            <Table rows={events.filter((e) => !picked || e.by === picked)} cols={[{ label: 'When', get: (e) => when(e.at) }, { label: 'Staff', get: (e) => e.by }, { label: 'Type', get: (e) => KINDS[e.kind] }, { label: 'Bill or order', get: (e) => e.ref }, { label: 'Detail', get: (e) => e.what }, { label: 'Reason', get: (e) => e.reason || '–' }, { label: 'Value', num: true, get: (e) => (e.value ? rupees(e.value) : '–') }]} />
          </>}
        </>;
      }}</Loading>
      <p className="mute">Coupon discounts are left out. “Not recorded” means the staff member could not be matched with certainty.</p>
    </>
  );
}
