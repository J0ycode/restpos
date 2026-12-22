import { useState } from 'react';
import { Link } from 'react-router-dom';
import { post, useData } from '../api.js';
import { newTickets } from '../print.jsx';
import { Ask, CHANNELS, clock, Empty, Loading, orderName, Page, rupees, Table, Tabs, today, TYPES, useAct, useApp } from '../ui.jsx';

const STATUS = { nocharge: 'no charge' };
const NEXT = { pickup: { preparing: ['ready', 'Mark ready'], ready: ['delivered', 'Handed over'] }, delivery: { preparing: ['ready', 'Mark ready'], ready: ['dispatched', 'Send out'], dispatched: ['delivered', 'Delivered'] } };

export default function Orders() {
  const [tab, setTab] = useState('active');
  const [date, setDate] = useState(today());
  const [q, setQ] = useState('');
  const [ask, setAsk] = useState(null);
  const [act, busy] = useAct();
  const { outlet, print } = useApp();
  const state = useData(tab === 'active' ? '/orders' : `/orders?scope=history&date=${date}`);
  const go = (o, path, body, done) => act(async () => {
    const after = await post(`/orders/${o._id}/${path}`, body);
    state.reload();
    const kots = after.lines && (await newTickets(o, after, outlet));
    if (kots) print(kots);
  }, done);
  return (
    <Page title="Orders" actions={<Link className="button primary" to="/sell">New order</Link>}>
      <Tabs tabs={[['active', 'Active'], ['history', 'All orders by day']]} value={tab} onChange={setTab} />
      {tab === 'history' && <div className="row bar"><input type="date" aria-label="Day" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} /><input type="search" aria-label="Search orders" placeholder="Invoice, table or phone" value={q} onChange={(e) => setQ(e.target.value)} /></div>}
      <Loading state={state}>{(list) => (tab === 'history'
        ? <Table empty="No orders found." rows={list.filter((o) => !q || `${o.invoiceNo} ${orderName(o)} ${o.customer?.phone} ${o.customer?.name}`.toLowerCase().includes(q.toLowerCase()))} cols={[
          { label: 'Order', get: (o) => <Link to={`/sell?order=${o._id}`}>{orderName(o)}</Link> }, { label: 'Invoice', get: (o) => o.invoiceNo || '' }, { label: 'Time', get: (o) => clock(o.createdAt) },
          { label: 'Type', get: (o) => `${TYPES[o.type]} · ${CHANNELS[o.channel]}` }, { label: 'Customer', get: (o) => o.customer?.name || o.customer?.phone || '' }, { label: 'Status', get: (o) => <span className="tag">{STATUS[o.status] || o.status}</span> }, { label: 'Total', num: true, get: (o) => rupees(o.totals.total) }]} />
        : !list.length ? <Empty>No active orders.</Empty> : (
          <div className="cards">{[...list].sort((a, b) => b.needsAccept - a.needsAccept).map((o) => {
            const next = NEXT[o.type]?.[o.stage];
            return (
              <article key={o._id} className={o.needsAccept ? 'card order hot' : 'card order'}>
                <div className="spread"><h2>{TYPES[o.type]} {orderName(o)}</h2><strong>{rupees(o.totals.total)}</strong></div>
                <div className="row"><span className={['paid', 'nocharge'].includes(o.status) ? 'tag ok' : 'tag gold'}>{STATUS[o.status] || o.status}</span>{o.type !== 'dinein' && !o.needsAccept && <span className="tag">{o.stage}</span>}<span className="mute">{CHANNELS[o.channel]}, {clock(o.createdAt)}</span></div>
                <p>{o.lines.filter((l) => l.status !== 'void').map((l) => `${l.qty} × ${l.name}`).join(', ')}</p>
                {(o.customer?.phone || o.customer?.name) && <p className="mute">{[o.customer.name, o.customer.phone, o.customer.address].filter(Boolean).join(' · ')}</p>}
                {o.rider && <p>Rider: {o.rider}</p>}
                <div className="row">
                  {o.needsAccept ? <><button type="button" className="primary" disabled={busy} onClick={() => go(o, 'accept', {}, 'Accepted')}>Accept</button><button type="button" className="danger" onClick={() => setAsk({ o, path: 'reject', title: 'Reject order', fields: [{ name: 'reason', label: 'Reason', required: true }] })}>Reject</button></>
                    : next && <button type="button" className="solid" disabled={busy} onClick={() => (next[0] === 'dispatched' ? setAsk({ o, path: 'stage', body: { stage: 'dispatched' }, title: 'Send out for delivery', fields: [{ name: 'rider', label: 'Rider name and phone' }] }) : go(o, 'stage', { stage: next[0] }))}>{next[1]}</button>}
                  <Link className="button" to={`/sell?order=${o._id}`}>Open</Link>
                </div>
              </article>
            );
          })}</div>))}</Loading>
      {ask && <Ask title={ask.title} fields={ask.fields} submit={ask.title} onClose={() => setAsk(null)} onSubmit={async (v) => { await post(`/orders/${ask.o._id}/${ask.path}`, { ...ask.body, ...v }); state.reload(); }} />}
    </Page>
  );
}
