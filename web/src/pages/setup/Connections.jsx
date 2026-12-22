import { useData } from '../../api.js';
import { Loading, Table, when } from '../../ui.jsx';

const On = ({ on, children }) => <span className={on ? 'tag ok' : 'tag'}>{on ? children || 'On' : 'Off'}</span>;
const KINDS = { accepted: 'Order accepted', ready: 'Order ready', dispatched: 'Order sent out', cancelled: 'Order cancelled', paid: 'Order paid' };
export default function Connections() {
  return <Loading state={useData('/connections')}>{({ razorpay: p, whatsapp: w }) => <div className="two">
    <section className="card"><h2>Online payment <On on={p.on}>{p.test ? 'Test mode' : 'On'}</On></h2>
      <p>Guests pay by UPI, card, wallet or net banking on a Razorpay page. The bill closes by itself when the money arrives.</p>
      {p.on ? <p className="mute">{p.webhook ? 'Razorpay tells this server about each payment, and the server checks as well.' : 'The webhook is not set up, so each payment takes up to half a minute to show.'}</p> : <p className="mute">Whoever runs the server adds the Razorpay keys. The README has the steps.</p>}</section>
    <section className="card"><h2>WhatsApp Business</h2>
      <div className="spread"><span>Order updates and bills</span><On on={w.orders} /></div><div className="spread"><span>Offers in campaigns</span><On on={w.offers} /></div>
      <p>Website guests can ask for updates when they order. Offers go only to customers who agreed to them.</p>
      {!(w.orders && w.offers) && <p className="mute">Whoever runs the server adds the WhatsApp keys and approved templates. The README has the steps.</p>}
      {w.failed.length > 0 && <><h3>Not sent</h3><Table rows={w.failed} cols={[{ label: 'When', get: (m) => when(m.createdAt) }, { label: 'To', get: (m) => m.to }, { label: 'What', get: (m) => KINDS[m.kind] }, { label: 'Reason', get: (m) => m.error }]} /></>}</section>
  </div>}</Loading>;
}
