import { useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { post, useData } from '../api.js';
import { waLink } from '../pages/guest/links.js';
import { StopOffers } from '../pages/guest/StopOffers.jsx';
import { JoinWaitlist, WaitPlace } from '../pages/guest/Waitlist.jsx';
import { Dialog, Loading, Page, Table, today, useAct, useApp, when } from '../ui.jsx';

export const nav = { path: '/campaigns', label: 'Campaigns', roles: ['manager'] };
export const guest = { path: '/guest/*', Page: GuestRoutes };

function GuestRoutes() {
  return <Routes><Route path="waitlist/:slug" element={<JoinWaitlist />} /><Route path="place/:token" element={<WaitPlace />} /><Route path="stop/:token" element={<StopOffers />} /><Route path="*" element={<Navigate to="/" replace />} /></Routes>;
}

const GROUPS = { regular: '5 visits or more', away: 'Away 30 days', birthday: 'Birthday this month', tier: 'Loyalty tier' };
const STATUS = { pending: 'Waiting', opened: 'Opened', sending: 'Sending', sent: 'Sent', failed: 'Failed', skipped: 'Skipped, no consent' };
const groupName = (c) => (c.segment === 'tier' ? `${c.tier} tier` : GROUPS[c.segment]);

export default function Campaigns() {
  const list = useData('/campaigns');
  const [writing, setWriting] = useState(false);
  const [open, setOpen] = useState(null);
  return (
    <Page title="Campaigns" actions={<button type="button" className="primary" onClick={() => setWriting(true)}>New campaign</button>}>
      <p>Only customers who agreed to receive offers are included. Record that under Guests, or let guests tick the box when they order.</p>
      <Loading state={list}>{(rows) => <Table rows={rows} empty="No campaigns yet." cols={[{ label: 'When', get: (c) => when(c.createdAt) }, { label: 'Group', get: groupName }, { label: 'Message', get: (c) => c.message }, { label: 'Done', num: true, get: (c) => `${c.done} of ${c.total}` }, { label: 'Actions', num: true, get: (c) => <button type="button" onClick={() => setOpen(c._id)}>View</button> }]} />}</Loading>
      {writing && <Dialog wide title="New campaign" onClose={() => setWriting(false)}><Write onDone={(c) => { setWriting(false); setOpen(c._id); list.reload(); }} /></Dialog>}
      {open && <Dialog wide title="Campaign" onClose={() => { setOpen(null); list.reload(); }}><Send id={open} /></Dialog>}
    </Page>
  );
}

function Write({ onDone }) {
  const options = useData('/campaigns/options');
  const coupons = useData('/coupons');
  const [v, setV] = useState({ segment: 'regular', tier: '', code: '', message: 'Hello {name}, we would love to see you again at {outlet}.', provider: 'chat' });
  const [preview, setPreview] = useState(null);
  const [act, busy] = useAct();
  const set = (k) => (e) => { setV((x) => ({ ...x, [k]: e.target.value })); setPreview(null); };
  const body = { segment: v.segment, message: v.message, code: v.code, ...(v.segment === 'tier' ? { tier: v.tier } : {}) };
  const active = (coupons.data || []).filter((c) => c.active && (!c.validTo || c.validTo >= today()));
  return <Loading state={options}>{(o) => (
    <form className="form" onSubmit={(e) => { e.preventDefault(); act(async () => setPreview(await post('/campaigns/preview', body))); }}>
      <label className="field"><span>Send to</span><select value={v.segment} onChange={set('segment')}>{Object.entries(GROUPS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      {v.segment === 'tier' && <label className="field"><span>Tier</span><select required value={v.tier} onChange={set('tier')}><option value="" disabled>Choose</option>{o.tiers.map((x) => <option key={x}>{x}</option>)}</select></label>}
      <label className="field"><span>Coupon (optional)</span><select value={v.code} onChange={set('code')}><option value="">No coupon</option>{active.map((c) => <option key={c._id}>{c.code}</option>)}</select></label>
      <label className="field"><span>How to send</span><select value={v.provider} onChange={set('provider')}>{o.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
      <label className="field" style={{ gridColumn: '1 / -1' }}><span>Message</span><textarea rows="4" required maxLength={1000} value={v.message} onChange={set('message')} /><small>{'{name}'}, {'{code}'} and {'{outlet}'} are filled in for each customer. A link to stop offers is added at the end.</small></label>
      {preview && <section className="card" style={{ gridColumn: '1 / -1' }} role="status"><h3>{preview.included} of {preview.matched} customers in this group agreed to offers</h3>{preview.samples.map((s, i) => <p key={i} style={{ whiteSpace: 'pre-wrap' }}>{s.text}</p>)}</section>}
      <div className="row end"><button disabled={busy}>Preview</button><button type="button" className="primary" disabled={busy || !preview?.included} onClick={() => act(async () => onDone(await post('/campaigns', { ...body, provider: v.provider })))}>Create campaign</button></div>
    </form>
  )}</Loading>;
}

function Send({ id }) {
  const state = useData(`/campaigns/${id}`);
  const { toast } = useApp();
  const [act, busy] = useAct();
  // The tab is opened first, inside the click, so browsers do not block it while consent is checked again.
  const chat = (m) => {
    const tab = window.open('', '_blank');
    if (!tab) return toast('Allow pop-ups for this site to open the chat', true);
    tab.opener = null;
    return act(async () => {
      try {
        const r = await post(`/campaigns/${id}/messages/${m._id}/open`);
        tab.location.href = waLink(r.phone, `${r.text}\n\nStop offers: ${window.location.origin}${r.stopPath}`);
      } catch (e) {
        tab.close();
        throw e;
      } finally {
        state.reload();
      }
    });
  };
  const send = (retry) => act(async () => {
    try {
      let r = await post(`/campaigns/${id}/send`, { retry });
      while (r.left > 0) r = await post(`/campaigns/${id}/send`);
      toast(r.failed ? `${r.failed} messages could not be sent` : 'All messages sent', r.failed > 0);
    } finally {
      state.reload();
    }
  });
  return <Loading state={state}>{(c) => {
    const count = (s) => c.messages.filter((m) => m.status === s).length;
    return <>
      <p>{groupName(c)} · by {c.by} · {when(c.createdAt)}</p>
      {c.manual ? <p>Open each chat, then press send in WhatsApp. “Opened” means the chat was opened here, not that the message was sent.</p> : <div className="row">
        {count('pending') + count('sending') > 0 && <button type="button" className="primary" disabled={busy} onClick={() => window.confirm(`Send to ${count('pending') + count('sending')} customers now?`) && send(false)}>Send now</button>}
        {count('failed') > 0 && <button type="button" disabled={busy} onClick={() => send(true)}>Try {count('failed')} failed again</button>}
      </div>}
      <Table rows={c.messages} cols={[{ label: 'Name', get: (m) => m.name || 'Guest' }, { label: 'Phone', get: (m) => m.phone }, { label: 'Status', get: (m) => <span className={['opened', 'sent'].includes(m.status) ? 'tag ok' : m.status === 'failed' ? 'tag bad' : 'tag'}>{STATUS[m.status]} {m.at && when(m.at)}</span> }, ...(c.manual ? [{ label: 'Actions', num: true, get: (m) => (m.allowed ? <button type="button" className={m.status === 'pending' ? 'primary' : ''} disabled={busy} onClick={() => chat(m)}>{m.status === 'pending' ? 'Open chat' : 'Open again'}</button> : <span className="mute">Opted out</span>) }] : [])]} />
    </>;
  }}</Loading>;
}
