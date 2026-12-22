import { useState } from 'react';
import { Download, KeyRound, Plus, Printer, RefreshCw, Send } from 'lucide-react';
import { TAX_RATES } from '../../../shared/billing.js';
import { patch, post, useData } from '../api.js';
import { qrImage, TableCodes } from '../print.jsx';
import { Dialog, Form, Loading, Page, Records, Table, Tabs, useAct, useApp, when } from '../ui.jsx';
import Checklist from './setup/Checklist.jsx';
import Connections from './setup/Connections.jsx';
import Printers from './setup/Printers.jsx';

const num = (name, label, hint) => ({ name, label, type: 'number', hint });
const outletFields = [
  { name: 'name', label: 'Outlet name', required: true }, { name: 'code', label: 'Invoice code', required: true, hint: '1 to 4 capital letters or digits. Starts every invoice number.' }, { name: 'slug', label: 'Web address name', required: true, hint: 'Small letters, digits and dashes' }, { name: 'phone', label: 'Phone', type: 'tel' },
  { name: 'address', label: 'Address', type: 'area' }, { name: 'footer', label: 'Message on the bill' }, { name: 'gstin', label: 'GSTIN' }, { name: 'fssai', label: 'FSSAI licence' }, { name: 'upiId', label: 'UPI ID', hint: 'Prints a payment QR on bills' },
  { name: 'defaultTaxRate', label: 'Tax on charges', type: 'select', numeric: true, required: true, initial: 5, options: TAX_RATES.map((r) => [r, `${r}%`]) },
  { ...num('servicePct', 'Service charge %'), hint: 'Dine in only. Guests may ask to remove it.' }, { name: 'packagingFee', label: 'Packing fee', type: 'money' }, { name: 'deliveryFee', label: 'Delivery fee', type: 'money' },
  num('pickupUp', 'Raise pickup prices by %'), num('deliveryUp', 'Raise delivery prices by %'), num('aggregatorUp', 'Raise Zomato and Swiggy prices by %'),
  num('maxCashierDiscount', 'Largest cashier discount %'), num('pointsPer100', 'Points earned per ₹100'), { name: 'pointValue', label: 'One point is worth', type: 'money', initial: 100 },
  { name: 'stationText', label: 'Kitchen stations', required: true, initial: 'Kitchen', hint: 'Separate with commas' },
  { name: 'taxInclusive', label: 'Menu prices already include tax', type: 'check' }, { name: 'webOrdering', label: 'Take orders on the website', type: 'check', initial: true },
];
const toForm = (o) => ({ ...o, pickupUp: o.markup?.pickup, deliveryUp: o.markup?.delivery, aggregatorUp: o.markup?.aggregator, stationText: o.stations.join(', ') });
const fromForm = ({ pickupUp, deliveryUp, aggregatorUp, stationText, ...v }) => ({ ...v, markup: { pickup: pickupUp, delivery: deliveryUp, aggregator: aggregatorUp }, stations: stationText.split(',').map((s) => s.trim()).filter(Boolean) });

export default function Settings() {
  const { outlet, user, refresh, toast } = useApp();
  const owner = user.role === 'owner';
  const [chosen, setTab] = useState(null);
  const setup = useData('/setup/checklist');
  // A new outlet opens on its checklist. Once everything is done, Settings opens on the outlet details.
  const tab = chosen || (setup.data ? (setup.data.left ? 'setup' : 'outlet') : setup.error ? 'outlet' : null);
  const [adding, setAdding] = useState(false);
  return (
    <Page title="Settings" actions={owner && <button type="button" onClick={() => setAdding(true)}><Plus aria-hidden="true" />Add outlet</button>}>
      <Tabs value={tab} onChange={setTab} tabs={[['setup', 'Setup checklist'], ['outlet', 'Outlet'], ['tables', 'Tables and QR codes'], ['online', 'Online orders'], ['connections', 'Payments and WhatsApp'], ['printers', 'Printers'], ['device', 'This till'], ['log', 'Activity log'], ...(owner ? [['backup', 'Backup']] : [])]} />
      <div key={tab} className="form">
        {!tab && <p className="empty">Loading…</p>}
        {tab === 'setup' && <Checklist onTab={setTab} />}
        {tab === 'outlet' && <div className="card wide"><Form fields={owner ? outletFields : outletFields.filter((f) => !['gstin', 'upiId'].includes(f.name))} value={toForm(outlet)} onSubmit={async (v) => { await patch(`/outlets/${outlet._id}`, fromForm(v)); await refresh(); toast('Settings saved'); }} /></div>}
        {tab === 'tables' && <Tables />}
        {tab === 'online' && <Online owner={owner} />}
        {tab === 'connections' && <Connections />}
        {tab === 'printers' && <Printers />}
        {tab === 'device' && <Device />}
        {tab === 'log' && <Log />}
        {tab === 'backup' && owner && <Backup />}
      </div>
      {adding && <Dialog wide title="Add outlet" onClose={() => setAdding(false)}><Form fields={outletFields} submit="Add outlet" onSubmit={async (v) => { await post('/outlets', fromForm(v)); await refresh(); setAdding(false); toast('Outlet added. Choose it from the menu on the left.'); }} /></Dialog>}
    </Page>
  );
}
function Tables() {
  const { outlet, print } = useApp();
  const tables = useData('/tables');
  const [act, busy] = useAct();
  const url = (t) => `${window.location.origin}/t/${t.token}`;
  const codes = (list) => act(async () => print(<TableCodes outlet={outlet} codes={await Promise.all(list.map(async (t) => ({ name: t.name, qr: await qrImage(url(t)) })))} />));
  return <Records path="/tables" noun="table" toolbar={<button type="button" disabled={busy || !tables.data?.length} onClick={() => codes(tables.data)}><Printer aria-hidden="true" />Print all QR codes</button>}
    cols={[{ label: 'Table', get: (t) => t.name }, { label: 'Area', get: (t) => t.area }, { label: 'Seats', num: true, get: (t) => t.seats }, { label: 'Guest page', get: (t) => <a href={url(t)} target="_blank" rel="noreferrer">Open</a> }]}
    actions={(t, reload) => <><button type="button" onClick={() => codes([t])}><Printer aria-hidden="true" />Print QR</button><button type="button" onClick={() => window.confirm(`Replace the QR code for ${t.name}? The printed one stops working.`) && act(async () => { await post(`/tables/${t._id}/new-code`); reload(); }, 'New code ready to print')}><RefreshCw aria-hidden="true" />Replace QR</button></>}
    fields={[{ name: 'name', label: 'Table name', required: true }, { name: 'area', label: 'Area', required: true }, { name: 'seats', label: 'Seats', type: 'number', required: true, initial: 4 }]} />;
}
function Online({ owner }) {
  const { outlet } = useApp();
  const [secret, setSecret] = useState('');
  const [act, busy] = useAct();
  const site = `${window.location.origin}/store/${outlet.slug}`;
  return <div className="two">
    <section className="card"><h2>Your ordering website</h2><p>Share this link so guests can order pickup or delivery.</p><a href={site} target="_blank" rel="noreferrer">{site}</a></section>
    <section className="card"><h2>Zomato and Swiggy</h2><p>Their order feeds need a partner agreement with each company. A connector posts orders here, signed with your secret:</p><code style={{ overflowWrap: 'anywhere' }}>POST {window.location.origin}/api/partners/zomato/{outlet.slug}/orders</code>
      <div className="row"><button type="button" disabled={busy} onClick={() => act(() => post('/partners/zomato/test-order'), 'Test order sent')}><Send aria-hidden="true" />Send test order</button>{owner && <button type="button" disabled={busy} onClick={() => window.confirm('Create a new secret? The old one stops working.') && act(async () => setSecret((await post(`/outlets/${outlet._id}/secret`)).secret))}><KeyRound aria-hidden="true" />New secret</button>}</div>
      {secret && <p>Copy this now. It is not shown again.<br /><code style={{ overflowWrap: 'anywhere' }}>{secret}</code></p>}</section>
  </div>;
}
function Device() {
  const [auto, setAuto] = useState(localStorage.getItem('tk.autokot') === '1');
  return <div className="card"><label className="check"><input type="checkbox" checked={auto} onChange={(e) => { setAuto(e.target.checked); localStorage.setItem('tk.autokot', e.target.checked ? '1' : '0'); }} />Print a kitchen ticket each time an order is sent from this till</label><p className="mute">Bills and tickets are laid out for 80 mm thermal printers and use this computer’s default printer. Tickets and bills with a network printer go there instead.</p></div>;
}
function Backup() {
  const { outlet } = useApp();
  const daily = useData('/backups');
  const [act, busy] = useAct();
  return <><section className="card"><h2>Daily backup</h2><Loading state={daily}>{(b) => <>
    {b.error && <p className="bad-text" role="alert">The last backup failed: {b.error}</p>}
    <p>The server saves the whole database once a day, after 4 in the morning, and keeps the last 14. They are in <code style={{ overflowWrap: 'anywhere' }}>{b.folder}</code></p><p className="mute">Copy that folder to another computer or a private cloud drive. A backup on the same disk is lost with the disk. The README explains how to restore one.</p>
    <Table rows={b.files.map((f) => ({ ...f, _id: f.name }))} empty="No backup yet." cols={[{ label: 'File', get: (f) => f.name }, { label: 'Saved', get: (f) => when(f.at) }, { label: 'Size', num: true, get: (f) => `${Math.max(1, Math.round(f.size / 1024)).toLocaleString('en-IN')} KB` }]} />
  </>}</Loading><div className="row"><button type="button" disabled={busy} onClick={() => act(async () => { await post('/backups'); daily.reload(); }, 'Backup saved')}>Back up now</button></div></section>
  <section className="card"><h2>Download a backup</h2><p>One JSON file with every record of {outlet.name}: orders, menu, stock, guests, staff and money. Passwords, secrets and access tokens are left out.</p><p className="mute">The file holds guest phone numbers and salaries, so keep it somewhere safe. Each download is written to the activity log. A complete file ends with "complete": true.</p><div className="row"><a className="button" href={`/api/backup?outlet=${outlet._id}`} download><Download aria-hidden="true" />Download backup</a></div></section></>;
}
function Log() {
  return <Loading state={useData('/audit')}>{(rows) => <Table rows={rows} cols={[{ label: 'When', get: (r) => when(r.createdAt) }, { label: 'Who', get: (r) => r.by }, { label: 'What', get: (r) => r.action }, { label: 'Details', get: (r) => r.detail }]} />}</Loading>;
}
