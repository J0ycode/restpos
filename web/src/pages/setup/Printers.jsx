import { useEffect, useState } from 'react';
import { KeyRound, Printer, RotateCw } from 'lucide-react';
import { patch, post, useData } from '../../api.js';
import { Form, Loading, Table, useAct, useApp, when } from '../../ui.jsx';

export default function Printers() {
  const { outlet, refresh, toast } = useApp();
  const status = useData('/print/status');
  const { reload } = status;
  useEffect(() => { const timer = setInterval(reload, 5000); return () => clearInterval(timer); }, [reload]);
  const [key, setKey] = useState('');
  const [act, busy] = useAct();
  const fields = [{
    name: 'printers', label: 'Printers', type: 'rows', keepId: true, add: 'Add printer',
    hint: 'Each printer needs a fixed address on your network. Add a printer twice if it prints two things.',
    fields: [
      { name: 'name', label: 'Name', required: true }, { name: 'host', label: 'Address, such as 192.168.1.50', required: true },
      { name: 'use', label: 'Prints', type: 'select', required: true, options: [['*bills', 'Bills'], ...outlet.stations.map((s) => [s, `${s} tickets`])] },
      { name: 'width', label: 'Paper', type: 'select', numeric: true, required: true, initial: 48, options: [[48, '80 mm'], [32, '58 mm']] },
    ],
  }];
  const again = (fn, done) => act(async () => { await fn(); status.reload(); }, done);
  return <>
    <section className="card"><h2>Network printers</h2><p>Kitchen tickets print by themselves on the printer for their station. Bills print there instead of on this computer.</p>
      <Form key={JSON.stringify(outlet.printers)} fields={fields} value={{ printers: outlet.printers }} submit="Save printers" onSubmit={async (v) => { await patch(`/outlets/${outlet._id}`, v); await refresh(); toast('Printers saved'); }} />
      {outlet.printers?.length > 0 && <div className="row">{outlet.printers.map((p) => <button type="button" key={p._id} disabled={busy} onClick={() => again(() => post(`/printers/${p._id}/test`), 'Test page sent')}><Printer aria-hidden="true" />Test {p.name}</button>)}</div>}</section>
    <section className="card"><h2>Print helper</h2>
      <Loading state={status}>{(s) => <>
        <p><span className={s.on ? 'tag ok' : 'tag'}>{s.on ? 'Running' : 'Not running'}</span> {!s.on && s.seenAt && `Last seen ${when(s.seenAt)}.`} {s.waiting > 0 && `${s.waiting} waiting to print.`}</p>
        <p>A small program on one computer in the restaurant passes each ticket to the printers. It needs Node 22 or later.</p>
        <ol><li>Copy <code>scripts/print-helper.js</code> to that computer.</li><li>Next to it, make a file named <code>print-helper.env</code> with the two lines below.</li><li>Run <code>node print-helper.js</code> and leave it open.</li></ol>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{`TABLEKART_URL=${window.location.origin}\nPRINT_KEY=${key || '(make a key first)'}`}</pre>
        {key && <p>Copy the key now. It is not shown again.</p>}
        <div className="row"><button type="button" disabled={busy} onClick={() => window.confirm('Make a new key? A print helper using the old one stops.') && act(async () => setKey((await post('/print/token')).secret))}><KeyRound aria-hidden="true" />New key</button></div>
        {s.failed.length > 0 && <><h3>Did not print</h3><Table rows={s.failed} cols={[{ label: 'When', get: (j) => when(j.createdAt) }, { label: 'What', get: (j) => j.label }, { label: 'Printer', get: (j) => j.name }, { label: 'Reason', get: (j) => j.error }, { label: 'Actions', num: true, get: (j) => <button type="button" disabled={busy} onClick={() => again(() => post(`/print/jobs/${j._id}/retry`), 'Sent again')}><RotateCw aria-hidden="true" />Print again</button> }]} /></>}
      </>}</Loading></section>
  </>;
}
