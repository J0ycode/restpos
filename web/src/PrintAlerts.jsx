import { useEffect, useRef, useState } from 'react';
import { Printer, RotateCw } from 'lucide-react';
import { post, useData } from './api.js';
import { chime, clock, Dialog, useAct } from './ui.jsx';

/** Tickets and bills that did not come out. The line stays on every staff screen until they print or someone clears them. */
export function PrintAlerts() {
  const { data, reload } = useData('/print/alerts');
  const [open, setOpen] = useState(false);
  const [act, busy] = useAct();
  const known = useRef(new Set());
  useEffect(() => { const timer = setInterval(reload, 15000); return () => clearInterval(timer); }, [reload]);
  useEffect(() => {
    if (!data) return;
    if (data.some((j) => !known.current.has(j._id))) chime();
    known.current = new Set(data.map((j) => j._id));
    if (!data.length) setOpen(false);
  }, [data]);
  const go = (j, path, done) => act(async () => { await post(`/print/jobs/${j._id}/${path}`); await reload(); }, done);
  return <>
    <div role="alert">{data?.length > 0 && <div className="strip bad"><Printer aria-hidden="true" /><span><strong>{data.length === 1 ? `${data[0].label} did not print.` : `${data.length} tickets or bills did not print.`}</strong> {data[0].error}.</span><button type="button" onClick={() => setOpen(true)}>See and fix</button></div>}</div>
    {open && data?.length > 0 && <Dialog title="Did not print" onClose={() => setOpen(false)}>
      <p>Tell the kitchen about each ticket, or print it again. Clear it only when the kitchen knows.</p>
      {data.map((j) => <div className="spread" key={j._id}><span><strong>{j.label}</strong><br /><small className="mute">{clock(j.createdAt)}, {j.name}. {j.error}.{!j.failed && ' Still trying.'}</small></span>
        <span className="row end">{j.failed && <button type="button" disabled={busy} onClick={() => go(j, 'retry', 'Sent again')}><RotateCw aria-hidden="true" />Print again</button>}<button type="button" disabled={busy} aria-label={`Clear: ${j.label}`} onClick={() => go(j, 'clear', 'Cleared')}>Clear</button></span></div>)}
    </Dialog>}
  </>;
}
