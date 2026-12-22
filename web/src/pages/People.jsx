import { useMemo, useState } from 'react';
import { patch, post, useData } from '../api.js';
import { Ask, Dialog, Loading, Page, Records, rupees, Table, Tabs, useAct, useApp, when } from '../ui.jsx';
import { waLink } from './guest/links.js';

const STATUS = { booked: 'Booked', seated: 'Seated', cancelled: 'Cancelled', noshow: 'Did not come' };

export default function People() {
  const { may, outlet } = useApp();
  const [tab, setTab] = useState('bookings');
  const [seg, setSeg] = useState('all');
  const [collect, setCollect] = useState(null);
  const [history, setHistory] = useState(null);
  const tables = useData('/tables');
  const till = may('manager', 'cashier');
  const SEG = { all: () => true, regular: (c) => c.visits >= 5, away: (c) => c.lastVisit && Date.now() - new Date(c.lastVisit) > 30 * 86400000, owes: (c) => c.due > 0, birthday: (c) => c.birthday?.slice(5, 7) === String(new Date().getMonth() + 1).padStart(2, '0') };
  return (
    <Page title="Guests">
      <Tabs value={tab} onChange={setTab} tabs={[['bookings', 'Bookings and waitlist'], ['customers', 'Customers'], ...(may('manager') ? [['feedback', 'Reviews']] : [])]} />
      <div key={tab} className="form">
        {tab === 'bookings' && <Records path="/reservations" noun="booking"
          cols={[{ label: 'When', get: (r) => when(r.at) }, { label: 'Name', get: (r) => r.name }, { label: 'Phone', get: (r) => r.phone }, { label: 'Guests', num: true, get: (r) => r.covers }, { label: 'Table', get: (r) => tables.data?.find((t) => t._id === r.tableId)?.name || '' }, { label: 'Status', get: (r) => <span className="tag">{r.kind === 'waitlist' && r.status === 'booked' ? 'Waiting' : STATUS[r.status]}</span> }]}
          actions={(r, reload) => r.status === 'booked' && <>{r.kind === 'waitlist' && <a className="button" target="_blank" rel="noreferrer" href={waLink(r.phone, `Hello ${r.name}, your table at ${outlet.name} is ready. Please see the staff.`)}>Tell guest</a>}<button type="button" onClick={() => patch(`/reservations/${r._id}`, { status: 'seated' }).then(reload)}>Seat</button></>}
          fields={[{ name: 'kind', label: 'Type', type: 'select', required: true, initial: 'booking', options: [['booking', 'Booking'], ['waitlist', 'Waitlist']] }, { name: 'name', label: 'Name', required: true }, { name: 'phone', label: 'Phone', type: 'tel', required: true }, { name: 'covers', label: 'Guests', type: 'number', required: true, initial: 2 }, { name: 'at', label: 'Date and time', type: 'time', required: true, initial: new Date(Date.now() + 330 * 60000).toISOString().slice(0, 16) }, { name: 'tableId', label: 'Table', type: 'select', options: (tables.data || []).map((t) => [t._id, `${t.name} · ${t.seats} seats`]) }, { name: 'status', label: 'Status', type: 'select', required: true, initial: 'booked', options: Object.entries(STATUS) }, { name: 'notes', label: 'Notes', type: 'area' }]} />}
        {tab === 'customers' && <Customers {...{ seg, setSeg, SEG, till, setCollect, setHistory, outlet, canDelete: may('manager') }} />}
        {tab === 'feedback' && <Reviews />}
      </div>
      {collect && <Ask title={`Collect from ${collect.c.name || collect.c.phone}`} submit="Record payment" value={{ amount: collect.c.due, mode: 'cash' }} onClose={() => setCollect(null)} fields={[{ name: 'amount', label: 'Amount', type: 'money', required: true }, { name: 'mode', label: 'Paid by', type: 'select', required: true, options: [['cash', 'Cash'], ['upi', 'UPI'], ['card', 'Card']] }]} onSubmit={(v) => post(`/customers/${collect.c._id}/collect`, v).then(collect.reload)} />}
      {history && <Dialog wide title={`Orders by ${history.name || history.phone}`} onClose={() => setHistory(null)}><History id={history._id} /></Dialog>}
    </Page>
  );
}
function Customers({ seg, setSeg, SEG, till, setCollect, setHistory, outlet, canDelete }) {
  const all = useData('/customers');
  const records = useData('/guests/records');
  const [act, busy] = useAct();
  const more = useMemo(() => new Map((records.data || []).map((x) => [x.customerId, x])), [records.data]);
  const offers = (c, optIn) => window.confirm(optIn ? `Did ${c.name || c.phone} say they want offers on WhatsApp? The date and your name are recorded.` : `Stop all offers to ${c.name || c.phone}?`)
    && act(async () => { await post(`/customers/${c._id}/consent`, { optIn }); await records.reload(); }, optIn ? 'Offers allowed' : 'Offers stopped');
  const n = (k) => all.data?.filter(SEG[k]).length ?? 0;
  const hide = new Set((all.data || []).filter((c) => !SEG[seg](c)).map((c) => c._id));
  return (
    <>{records.error && <p className="bad-text" role="alert">Tiers and offers could not be loaded. {records.error.message}</p>}
    <Records path="/customers" noun="customer" canEdit={till} canDelete={canDelete} hide={hide}
      toolbar={<select style={{ width: 'auto' }} aria-label="Show" value={seg} onChange={(e) => setSeg(e.target.value)}><option value="all">Everyone ({n('all')})</option><option value="regular">5 visits or more ({n('regular')})</option><option value="away">Away 30 days ({n('away')})</option><option value="birthday">Birthday this month ({n('birthday')})</option><option value="owes">Owes money ({n('owes')})</option></select>}
      cols={[{ label: 'Name', get: (c) => c.name || 'Guest' }, { label: 'Phone', get: (c) => c.phone }, { label: 'Visits', num: true, get: (c) => c.visits }, { label: 'Spent', num: true, get: (c) => rupees(c.spent) }, { label: 'Last 12 months', num: true, get: (c) => (more.has(c._id) ? rupees(more.get(c._id).spend) : '') }, { label: 'Tier', get: (c) => more.get(c._id)?.tier && <span className="tag gold">{more.get(c._id).tier}</span> }, { label: 'Offers', get: (c) => { const k = more.get(c._id)?.consent; return <span style={{ whiteSpace: 'nowrap' }}>{k ? `${k.optIn ? 'Yes' : 'Stopped'}, ${when(k.at, { day: 'numeric', month: 'short', year: 'numeric' })}` : 'Not asked'}</span>; } }, { label: 'Points', num: true, get: (c) => c.points }, { label: 'Owes', num: true, get: (c) => (c.due ? <span className="bad-text">{rupees(c.due)}</span> : '') }]}
      actions={(c, reload) => till && <>{c.due > 0 && <button type="button" onClick={() => setCollect({ c, reload })}>Collect</button>}<button type="button" onClick={() => setHistory(c)}>Orders</button>{records.data && <button type="button" disabled={busy} onClick={() => offers(c, !more.get(c._id)?.consent?.optIn)}>{more.get(c._id)?.consent?.optIn ? 'Stop offers' : 'Allow offers'}</button>}<a className="button" target="_blank" rel="noreferrer" href={waLink(c.phone, `Hello ${c.name || ''}, this is ${outlet.name}. `)}>WhatsApp</a></>}
      fields={[{ name: 'name', label: 'Name', required: true }, { name: 'phone', label: 'Phone', type: 'tel', required: true }, { name: 'email', label: 'Email', type: 'email' }, { name: 'birthday', label: 'Birthday', type: 'date' }, { name: 'address', label: 'Address', type: 'area' }, { name: 'notes', label: 'Notes', type: 'area' }]} /></>
  );
}
function History({ id }) {
  return <Loading state={useData(`/customers/${id}/orders`)}>{(rows) => <Table rows={rows} empty="No orders yet." cols={[{ label: 'When', get: (o) => when(o.createdAt) }, { label: 'Invoice', get: (o) => o.invoiceNo }, { label: 'Status', get: (o) => o.status }, { label: 'Total', num: true, get: (o) => rupees(o.totals.total) }]} />}</Loading>;
}
function Reviews() {
  return <Loading state={useData('/feedback')}>{(rows) => <><p>{rows.length > 0 && `Average ${(rows.reduce((a, r) => a + r.rating, 0) / rows.length).toFixed(1)} out of 5 from ${rows.length} reviews`}</p><Table rows={rows} empty="No reviews yet. Guests can leave one from their order page after paying." cols={[{ label: 'When', get: (r) => when(r.createdAt) }, { label: 'Rating', num: true, get: (r) => `${r.rating} / 5` }, { label: 'Comment', get: (r) => r.comment }, { label: 'Guest', get: (r) => r.name || r.phone || '' }]} /></>}</Loading>;
}
