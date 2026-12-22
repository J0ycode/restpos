import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { patch, useData } from '../api.js';
import { clock, Dialog, Loading, Page, rupees, useAct } from '../ui.jsx';

const KEY = [['', 'Free'], ['booked', 'Booked'], ['open', 'Eating'], ['billed', 'Bill printed'], ['serve', 'Food to serve'], ['late', 'Guest order or late food']];
const Chairs = ({ n, side }) => <div className={`chairs ${side}`} aria-hidden="true">{Array.from({ length: n }, (_, i) => <i key={i} />)}</div>;

const minutes = (d) => Math.max(0, Math.floor((Date.now() - new Date(d)) / 60000));
const span = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);
/** Minutes since the oldest dish still being cooked was sent, or null when nothing is pending. */
const foodWait = (orders) => {
  const sent = orders.flatMap((o) => o.lines).filter((l) => l.sentAt && ['queued', 'preparing'].includes(l.status)).map((l) => +new Date(l.sentAt));
  return sent.length ? minutes(Math.min(...sent)) : null;
};

/** The next booking for a table, from 3 hours before until an hour after its time. */
const nextBooking = (list, tableId) => (list || [])
  .filter((r) => r.tableId === tableId && r.kind === 'booking' && r.status === 'booked' && new Date(r.at) - Date.now() < 3 * 3600000 && Date.now() - new Date(r.at) < 3600000)
  .sort((a, b) => new Date(a.at) - new Date(b.at))[0];

function Booking({ booking: b, table, onClose, onOpen }) {
  const [act, busy] = useAct();
  const set = (status, then) => act(async () => { await patch(`/reservations/${b._id}`, { status }); then(); });
  return (
    <Dialog title={`${table.name} is booked`} onClose={onClose}>
      <p><strong>{b.name}</strong>, {b.covers} {b.covers === 1 ? 'guest' : 'guests'} at {clock(b.at)}<br />{b.phone}{b.notes && <><br />{b.notes}</>}</p>
      <button type="button" className="primary" disabled={busy} onClick={() => set('seated', () => onOpen({ guest: { name: b.name, phone: b.phone }, covers: b.covers }))}>Seat {b.name}</button>
      <button type="button" disabled={busy} onClick={() => onOpen()}>Use the table for someone else</button>
      <button type="button" disabled={busy} onClick={() => set('noshow', onClose)}>They did not come</button>
    </Dialog>
  );
}

export default function Floor() {
  const nav = useNavigate();
  const tables = useData('/tables');
  const orders = useData('/orders');
  const bookings = useData('/reservations');
  const [booked, setBooked] = useState(null);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 15000); return () => clearInterval(t); }, []);
  // Until the orders are here every table would look free, and a tap would start a second order.
  const live = (orders.data || []).filter((o) => o.tableId && ['open', 'billed'].includes(o.status));
  return (
    <Page title="Tables" actions={<div className="legend">{KEY.map(([state, label]) => <span key={label} className={state}><i aria-hidden="true" />{label}</span>)}</div>}>
      <Loading state={tables.data && !orders.data ? orders : tables}>{(list) => (list.length ? [...new Set(list.map((t) => t.area))].map((area) => (
        <section key={area} className="form"><h2>{area}</h2><div className="floor">
          {list.filter((t) => t.area === area).map((t) => {
            const mine = live.filter((o) => o.tableId === t._id);
            const o = mine[0];
            const booking = nextBooking(bookings.data, t._id);
            const state = !o ? (booking ? 'booked' : '') : mine.every((x) => x.status === 'billed') ? 'billed' : 'open';
            const wait = foodWait(mine);
            const count = (status) => mine.flatMap((x) => x.lines).filter((l) => l.status === status).reduce((a, l) => a + l.qty, 0);
            const [plates, onHold] = [count('ready'), count('new')];
            const slow = wait >= 20 ? 'late' : wait >= 10 ? 'soon' : '';
            return (
              <div key={t._id} className={`tbl ${state} ${slow} ${plates ? 'serve' : ''} ${mine.some((x) => x.needsAccept) ? 'waiting' : ''}`} style={{ width: Math.min(108 + Math.max(0, t.seats - 2) * 16, 230) }}>
                <Chairs n={Math.ceil(t.seats / 2)} side="top" /><Chairs n={Math.floor(t.seats / 2)} side="bot" />
                <button type="button" onClick={() => (!o && booking ? setBooked({ booking, table: t }) : nav(!o ? `/sell?table=${t._id}` : mine.length > 1 ? '/orders' : `/sell?order=${o._id}`))}><b>{t.name}</b>
                  <span>{o ? <>{rupees(mine.reduce((a, x) => a + x.totals.total, 0))}<br />{mine.length > 1 && <>{mine.length} bills<br /></>}{plates > 0 ? `${plates} to serve` : onHold > 0 ? `${onHold} on hold` : wait === null ? `here ${span(minutes(Math.min(...mine.map((x) => +new Date(x.createdAt)))))}` : `${slow === 'late' ? 'late' : 'food'}: ${span(wait)}`}{booking && <><br />next {clock(booking.at)}</>}</> : booking ? <>{clock(booking.at)}, {booking.covers}<br /><span className="who">{booking.name}</span></> : `${t.seats} seats`}</span></button>
              </div>
            );
          })}
        </div></section>
      )) : <p className="empty">No tables yet. Add them under Settings.</p>)}</Loading>
      {bookings.error && <p className="bad-text" role="alert">Bookings could not be loaded. {bookings.error.message}</p>}
      {booked && <Booking {...booked} onClose={() => { setBooked(null); bookings.reload(); }} onOpen={(state) => nav(`/sell?table=${booked.table._id}`, { state })} />}
    </Page>
  );
}
