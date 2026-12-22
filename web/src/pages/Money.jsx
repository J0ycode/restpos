import { useState } from 'react';
import { post, useData } from '../api.js';
import { PaymentsToCheck } from './PayOnline.jsx';
import { Ask, day, Dialog, Loading, Page, Records, rupees, Table, Tabs, toPaise, today, useAct, useApp, when } from '../ui.jsx';

export default function Money() {
  const { may } = useApp();
  const [tab, setTab] = useState('drawer');
  return (
    <Page title="Cash">
      <PaymentsToCheck />
      <Tabs value={tab} onChange={setTab} tabs={[['drawer', 'Cash drawer'], ['expenses', 'Expenses']]} />
      <div key={tab} className="form">{tab === 'drawer' ? <Drawer /> : <Records path="/expenses" noun="expense" canEdit={may('manager')} empty="No expenses yet. Pay cash expenses from the cash drawer tab."
        cols={[{ label: 'Date', get: (e) => day(e.date) }, { label: 'Category', get: (e) => e.category }, { label: 'Paid by', get: (e) => ({ cash: 'Cash', upi: 'UPI', card: 'Card', bank: 'Bank transfer' }[e.mode] || e.mode) }, { label: 'Note', get: (e) => e.note }, { label: 'By', get: (e) => e.by }, { label: 'Amount', num: true, get: (e) => rupees(e.amount) }]}
        fields={[{ name: 'date', label: 'Date', type: 'date', required: true, initial: today() }, { name: 'category', label: 'Category', required: true }, { name: 'amount', label: 'Amount', type: 'money', required: true }, { name: 'mode', label: 'Paid by', type: 'select', required: true, options: [['upi', 'UPI'], ['card', 'Card'], ['bank', 'Bank transfer']] }, { name: 'note', label: 'Note' }]} />}</div>
    </Page>
  );
}
const NOTES = [500, 200, 100, 50, 20, 10];
const noteText = (r) => [...(r.notes || []).filter((n) => n.count).map((n) => `${n.count} × ₹${n.value}`), r.coins ? `coins ${rupees(r.coins)}` : ''].filter(Boolean).join(', ');

/** Count first, then see the difference. */
function CloseDrawer({ onClose, onDone }) {
  const [counts, setCounts] = useState({});
  const [coins, setCoins] = useState('');
  const [note, setNote] = useState('');
  const [result, setResult] = useState(null);
  const [act, busy] = useAct();
  const total = NOTES.reduce((a, v) => a + v * 100 * Number(counts[v] || 0), toPaise(coins));
  const submit = (e) => {
    e.preventDefault();
    if (!total && !window.confirm('Close the drawer with no cash in it?')) return;
    act(async () => {
      setResult(await post('/register/close', { countedCash: total, notes: NOTES.map((value) => ({ value, count: Number(counts[value] || 0) })), coins: toPaise(coins), note }));
      onDone();
    });
  };
  if (result) {
    const gap = result.countedCash - result.expectedCash;
    return (
      <Dialog title="Drawer closed" onClose={onClose}>
        <div className="spread"><span>You counted</span><b>{rupees(result.countedCash)}</b></div>
        <div className="spread"><span>It should hold</span><b>{rupees(result.expectedCash)}</b></div>
        <p className={gap < 0 ? 'bad-text' : ''}><strong>{gap === 0 ? 'The cash matches.' : gap < 0 ? `${rupees(-gap)} short` : `${rupees(gap)} extra`}</strong></p>
        <button type="button" className="primary" onClick={onClose}>Done</button>
      </Dialog>
    );
  }
  return (
    <Dialog title="Close the drawer" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <p className="mute">Count the notes in the drawer. You will see the difference after you close it.</p>
        <div className="notes">{NOTES.map((v) => <label key={v}><span>₹{v} ×</span><input type="number" inputMode="numeric" min="0" max="100000" step="1" value={counts[v] || ''} placeholder="0" aria-label={`Number of ₹${v} notes`} onChange={(e) => setCounts((c) => ({ ...c, [v]: e.target.value }))} /><b>{rupees(v * 100 * Number(counts[v] || 0))}</b></label>)}
          <label><span>Coins ₹</span><input type="number" min="0" step="0.01" value={coins} placeholder="0" aria-label="Coins and small notes in rupees" onChange={(e) => setCoins(e.target.value)} /><b>{rupees(toPaise(coins))}</b></label></div>
        <div className="spread" role="status"><strong>Cash counted</strong><strong>{rupees(total)}</strong></div>
        <label className="field"><span>Note (optional)</span><input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row end"><button className="primary" disabled={busy}>Close the drawer</button></div>
      </form>
    </Dialog>
  );
}
function Drawer() {
  const { may } = useApp();
  const state = useData('/register');
  const [ask, setAsk] = useState(null);
  const ASK = {
    open: { title: 'Open the drawer', fields: [{ name: 'openingCash', label: 'Cash in the drawer now', type: 'money', required: true }], path: '/register/open' },
    payout: { title: 'Pay an expense in cash', fields: [{ name: 'amount', label: 'Amount', type: 'money', required: true }, { name: 'category', label: 'Category', required: true }, { name: 'note', label: 'Note' }], path: '/register/payout' },
    move: { title: 'Move cash', fields: [{ name: 'kind', label: 'What', type: 'select', required: true, options: [['bank', 'Drawer to bank'], ['owner', 'Drawer to owner'], ['add', 'Add cash to the drawer']], hint: 'This is not an expense, so profit does not change.' }, { name: 'amount', label: 'Amount', type: 'money', required: true }, { name: 'note', label: 'Note' }], path: '/register/move' },
  };
  return (
    <Loading state={state}>{({ current: c, history }) => <>
      {c ? <>
        <div className="stats">{'expectedCash' in c && <div className="card stat"><span>Should be in the drawer</span><b>{rupees(c.expectedCash)}</b></div>}<div className="card stat"><span>Opening cash</span><b>{rupees(c.openingCash)}</b></div><div className="card stat"><span>Opened by {c.openedBy}</span><b>{when(c.createdAt, { hour: 'numeric', minute: '2-digit' })}</b></div></div>
        <div className="row"><button type="button" className="primary" onClick={() => setAsk('close')}>Close the drawer</button><button type="button" onClick={() => setAsk('payout')}>Pay an expense in cash</button>{may('manager') && <button type="button" onClick={() => setAsk('move')}>Move cash</button>}</div>
        {c.moves && <Table rows={c.moves} empty="No cash movements yet." cols={[{ label: 'When', get: (m) => when(m.createdAt) }, { label: 'What', get: (m) => m.kind[0].toUpperCase() + m.kind.slice(1) }, { label: 'For', get: (m) => m.ref }, { label: 'By', get: (m) => m.by }, { label: 'Amount', num: true, get: (m) => rupees(m.amount) }]} />}
      </> : <div className="card"><p>The drawer is closed. Cash sales made now are not counted in any shift.</p><div><button type="button" className="primary" onClick={() => setAsk('open')}>Open the drawer</button></div></div>}
      <h2>Past shifts</h2>
      <Table rows={history} empty="No closed shifts yet." cols={[{ label: 'Opened', get: (r) => `${when(r.createdAt)} by ${r.openedBy}` }, { label: 'Closed', get: (r) => `${when(r.closedAt)} by ${r.closedBy}` }, { label: 'Expected', num: true, get: (r) => rupees(r.expectedCash) }, { label: 'Counted', num: true, get: (r) => rupees(r.countedCash) }, { label: 'Difference', num: true, get: (r) => <span className={r.countedCash < r.expectedCash ? 'bad-text' : ''}>{rupees(r.countedCash - r.expectedCash)}</span> }, { label: 'Notes counted', get: noteText }, { label: 'Note', get: (r) => r.note }]} />
      {ask === 'close' && <CloseDrawer onClose={() => setAsk(null)} onDone={state.reload} />}
      {ASK[ask] && <Ask {...ASK[ask]} submit={ASK[ask].title} onClose={() => setAsk(null)} onSubmit={(v) => post(ASK[ask].path, v).then(state.reload)} />}
    </>}</Loading>
  );
}
