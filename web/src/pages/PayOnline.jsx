import { useEffect, useState } from 'react';
import { post, useData } from '../api.js';
import { qrImage } from '../print.jsx';
import { Ask, Dialog, orderName, rupees, Table, useAct, useApp, when } from '../ui.jsx';

/** Shows the payment page as a code to scan. It turns to "Paid" by itself. */
export function PayOnline({ order, onClose }) {
  const [link, setLink] = useState(null);
  const [error, setError] = useState('');
  const paid = order.status === 'paid';
  const { _id: id, status } = order;
  useEffect(() => {
    if (status !== 'billed') return undefined;
    let live = true;
    let timer;
    post(`/orders/${id}/pay-link`).then(async (l) => {
      const qr = await qrImage(l.url);
      if (!live) return;
      setLink({ ...l, qr });
      timer = setInterval(() => post(`/orders/${id}/pay-link/check`).catch(() => {}), 8000);
    }).catch((e) => live && setError(e.message));
    return () => { live = false; clearInterval(timer); };
  }, [id, status]);
  return <Dialog title={paid ? 'Paid online' : `Pay ${rupees(order.totals.total)} online`} onClose={onClose}>
    {paid ? <><p>The money has arrived and the bill is closed.</p><button type="button" className="primary" onClick={onClose}>Done</button></>
      : error ? <p className="bad-text" role="alert">{error}</p>
        : !link ? <p role="status">Preparing the payment page…</p>
          : <><img className="pay-qr" src={link.qr} alt="Code that opens the payment page" /><p>The guest scans this and pays by UPI, card, wallet or net banking.</p><p style={{ overflowWrap: 'anywhere' }}><a href={link.url} target="_blank" rel="noreferrer">{link.url}</a></p><p className="mute" role="status">Waiting for the payment. You can close this. The bill still closes by itself.</p></>}
  </Dialog>;
}

/** Money that arrived online for a bill that could not be closed with it, such as one already paid in cash. */
export function PaymentsToCheck() {
  const { data, reload } = useData('/pay-links');
  const { may } = useApp();
  const [act, busy] = useAct();
  const [done, setDone] = useState(null);
  if (!data?.length) return null;
  return <section className="card hot"><h2>Online payments to check</h2><p>This money arrived, but the bill could not be closed with it.</p>
    <Table rows={data} cols={[{ label: 'When', get: (l) => when(l.updatedAt) }, { label: 'Order', get: (l) => (l.order ? orderName(l.order) : '') }, { label: 'Why', get: (l) => l.note }, { label: 'Payment', get: (l) => l.paymentId }, { label: 'Amount', num: true, get: (l) => rupees(l.amount) },
      ...(may('manager') ? [{ label: 'Actions', num: true, get: (l) => <span className="row end"><button type="button" disabled={busy} onClick={() => window.confirm(`Send ${rupees(l.amount)} back to the guest?`) && act(async () => { await post(`/pay-links/${l._id}/refund`); reload(); }, 'Refund sent')}>Send back</button><button type="button" onClick={() => setDone(l)}>Keep it</button></span> }] : [])]} />
    {!may('manager') && <p className="mute">A manager can send it back or keep it.</p>}
    {done && <Ask title="Keep this payment" submit="Mark as checked" fields={[{ name: 'reason', label: 'What was it used for?', required: true }]} onClose={() => setDone(null)} onSubmit={async (v) => { await post(`/pay-links/${done._id}/done`, v); reload(); }} />}
  </section>;
}
