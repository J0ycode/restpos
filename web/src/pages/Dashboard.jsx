import { CalendarClock } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useData } from '../api.js';
import { Empty, Loading, Page, rupees, Table, today, when } from '../ui.jsx';

const Bars = ({ rows, label, value, text }) => {
  const max = Math.max(1, ...rows.map(value));
  return <div className="bars">{rows.map((r) => <div key={label(r)}><span>{label(r)}</span><i style={{ width: `${(value(r) / max) * 100}%` }} /><span>{text(r)}</span></div>)}</div>;
};
const Reminder = ({ children }) => <p className="notice info"><CalendarClock aria-hidden="true" /><span>{children}</span></p>;
function CloseReminder() {
  const date = today(new Date(Date.now() - 86400000));
  const { data } = useData(`/insights/day-close?date=${date}`);
  if (!data) return null;
  if (!data.locked && data.day.sales.orders > 0) return <Reminder>Yesterday is not locked yet. <Link to={`/reports?view=close&date=${date}`}>Open day close</Link></Reminder>;
  if (data.changes.length) return <Reminder>Yesterday’s figures changed after it was locked. <Link to={`/reports?view=close&date=${date}`}>See what changed</Link></Reminder>;
  return null;
}
export default function Dashboard() {
  const state = useData('/dashboard');
  return (
    <Page title="Today" actions={<span className="mute">{when(new Date(), { weekday: 'long', day: 'numeric', month: 'long' })}</span>}>
      <Loading state={state}>{(d) => <>
        <CloseReminder />
        <div className="stats">
          <div className="card stat"><span>Sales</span><b>{rupees(d.now.sales)}</b><span className="mute">{rupees(d.before.sales)} by this time last week</span></div>
          <div className="card stat"><span>Paid orders</span><b>{d.now.orders}</b><span className="mute">{d.now.orders ? `${rupees(Math.round(d.now.sales / d.now.orders / 100) * 100)} on average` : 'None yet'}</span></div>
          <div className="card stat"><span>Still open</span><b>{rupees(d.open.total)}</b><span className="mute">{d.open.count} orders</span></div>
          <div className="card stat"><span>Customers owe</span><b>{rupees(d.credit)}</b><span className="mute">{rupees(d.now.refunds)} refunded today</span></div>
        </div>
        <div className="two">
          <section className="card"><h2>Sales by hour</h2>{d.hourly.length ? <Bars rows={d.hourly} label={(r) => r._id} value={(r) => r.total} text={(r) => rupees(r.total)} /> : <Empty>No paid orders yet today.</Empty>}</section>
          <section className="card"><h2>Best sellers</h2>{d.items.length ? <Table rows={d.items} cols={[{ label: 'Item', get: (r) => `${r.name} ${r.variant || ''}` }, { label: 'Sold', num: true, get: (r) => r.qty }, { label: 'Sales', num: true, get: (r) => rupees(r.total) }]} /> : <Empty>Nothing sold yet today.</Empty>}</section>
          <section className="card"><div className="spread"><h2>Running low</h2><Link to="/stock">Open stock</Link></div>{d.low.length ? <Table rows={d.low} cols={[{ label: 'Material', get: (m) => m.name }, { label: 'Left', num: true, get: (m) => `${m.stock} ${m.unit}` }, { label: 'Reorder at', num: true, get: (m) => `${m.minStock} ${m.unit}` }]} /> : <Empty>Everything is above its reorder level.</Empty>}</section>
          {d.compare.length > 1 && <section className="card"><div className="spread"><h2>Outlets today</h2><Link to="/reports?view=outlets">Compare outlets</Link></div><Table rows={d.compare} cols={[{ label: 'Outlet', get: (o) => o.name }, { label: 'Orders', num: true, get: (o) => o.orders }, { label: 'Sales', num: true, get: (o) => rupees(o.sales) }]} /></section>}
        </div>
      </>}</Loading>
    </Page>
  );
}
