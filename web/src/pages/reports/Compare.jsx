import { useState } from 'react';
import { useData } from '../../api.js';
import { Loading, Table, today, when } from '../../ui.jsx';
import { saveCsv } from './csv.js';
import { cell, col, Dates, partName, percentText, signed } from './parts.jsx';

const LIST = { daily: ['Sales by day', 'Day', 'Orders'], hourly: ['Sales by hour', 'Hour', 'Orders'], items: ['Items sold', 'Item', 'Sold'], categories: ['Categories', 'Category', 'Sold'], payments: ['Payment modes', 'Mode', 'Payments'], channels: ['Order channels', 'Channel', 'Orders'], staff: ['Staff sales', 'Staff', 'Orders'] };
const DAY = 86400000;
const shift = (date, days) => today(new Date(Date.parse(`${date}T00:00:00+05:30`) + days * DAY));
const short = (d) => (d ? when(`${d}T12:00:00+05:30`, { day: 'numeric', month: 'short' }) : 'no day');

export default function Compare() {
  const [name, setName] = useState('daily');
  const [now, setNow] = useState([shift(today(), -6), today()]);
  const [before, setBefore] = useState([shift(today(), -13), shift(today(), -7)]);
  const state = useData(`/insights/compare/${name}?from=${now[0]}&to=${now[1]}&from2=${before[0]}&to2=${before[1]}`);
  const length = Math.round((Date.parse(now[1]) - Date.parse(now[0])) / DAY) + 1;
  const [, head, counted] = LIST[name];
  const label = (r) => (name === 'daily' ? `${short(r.parts[0])} against ${short(r.parts[1])}` : r.parts.filter(Boolean).map((p) => partName(name, p)).join(', '));
  const save = () => saveCsv({
    columns: [col('label', head), col('count', `${counted}, this period`), col('countBefore', `${counted}, earlier`), col('now', 'This period', 'money'), col('before', 'Earlier', 'money'), col('change', 'Change', 'money'), col('percent', 'Change %')],
    rows: state.data.rows.map((r) => ({ ...r, label: label(r) })),
  }, `compare-${name}-${now[0]}-with-${before[0]}`);
  return (
    <>
      <div className="row bar"><select style={{ width: 'auto' }} aria-label="Report" value={name} onChange={(e) => setName(e.target.value)}>{Object.entries(LIST).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
        <button type="button" disabled={!state.data?.rows.length} onClick={save}>Download CSV</button></div>
      <div className="row bar"><b>This period</b><Dates name="This period" value={now} onChange={setNow} /></div>
      <div className="row bar"><b>Earlier</b><Dates name="Earlier period" value={before} onChange={setBefore} /><button type="button" onClick={() => setBefore([shift(now[0], -length), shift(now[0], -1)])}>Use the {length === 1 ? 'day' : `${length} days`} just before</button></div>
      <Loading state={state}>{(d) => <>
        <div className="stats">{d.summary.map((s) => <div className="card stat" key={s.label}><span>{s.label}</span><b>{cell(s.type, s.now)}</b><span className="mute">{cell(s.type, s.before)} earlier, {signed(s.type, s.change)} ({percentText(s)})</span></div>)}</div>
        <Table rows={d.rows} empty="Nothing in these dates." cols={[
          { label: head, get: label }, { label: counted, num: true, get: (r) => `${r.count} (${r.countBefore})` }, { label: 'This period', num: true, get: (r) => cell('money', r.now) }, { label: 'Earlier', num: true, get: (r) => cell('money', r.before) },
          { label: 'Change', num: true, get: (r) => signed('money', r.change) }, { label: 'Change %', num: true, get: percentText },
        ]} />
        <p className="mute">The figure in brackets is the earlier period. “New” means there was nothing to compare with.{['items', 'categories'].includes(name) && ' Item and category amounts are before discounts.'}</p>
      </>}</Loading>
    </>
  );
}
