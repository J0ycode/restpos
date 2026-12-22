import { useState } from 'react';
import { get, post, useData } from '../../api.js';
import { Loading, rupees, Table, useAct, useApp } from '../../ui.jsx';

const round4 = (n) => Math.round(n * 10000) / 10000;
const signed = (n) => (n > 0 ? `+${n}` : n);
export default function CountSheet() {
  const { outlet, toast } = useApp();
  const box = `tk.count.${outlet._id}`;
  const state = useData('/materials');
  const [counts, setCounts] = useState(() => JSON.parse(localStorage.getItem(box) || '{}'));
  const [preview, setPreview] = useState(null);
  const [note, setNote] = useState('');
  const [q, setQ] = useState('');
  const [act, busy] = useAct();
  // Counts are kept on this device until posted, so leaving the screen does not lose them.
  const save = (next) => { setCounts(next); localStorage.setItem(box, JSON.stringify(next)); };
  const filled = (state.data || []).filter((m) => (counts[m._id] ?? '') !== '').length;
  const compare = () => act(async () => {
    const mats = await get('/materials');
    setPreview(mats.filter((m) => (counts[m._id] ?? '') !== '').map((m) => {
      const counted = Number(counts[m._id]);
      const diff = round4(counted - m.stock);
      return { ...m, counted, diff, value: Math.round(diff * m.avgCost) };
    }));
  });
  const send = () => act(async () => {
    try {
      const out = await post('/stock-counts', { note, lines: preview.map((m) => ({ materialId: m._id, expected: m.stock, counted: m.counted })) });
      save({});
      setNote('');
      toast(`Posted ${out.count} counts`);
    } finally {
      setPreview(null);
      state.reload();
    }
  });
  if (preview) {
    const total = preview.reduce((a, m) => a + m.value, 0);
    return (
      <>
        <p>Check the differences. Nothing changes until you post.</p>
        <Table rows={preview} cols={[{ label: 'Material', get: (m) => m.name }, { label: 'Expected', num: true, get: (m) => `${m.stock} ${m.unit}` }, { label: 'Counted', num: true, get: (m) => `${m.counted} ${m.unit}` }, { label: 'Difference', num: true, get: (m) => <span className={m.diff < 0 ? 'bad-text' : ''}>{signed(m.diff)} {m.unit}</span> }, { label: 'Value', num: true, get: (m) => rupees(m.value) }]}
          foot={<tfoot><tr><td colSpan="4">Total difference</td><td className="num">{rupees(total)}</td></tr></tfoot>} />
        <label className="field"><span>Note (optional)</span><input value={note} maxLength="200" onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row end"><button type="button" onClick={() => setPreview(null)}>Back to the sheet</button><button type="button" className="primary" disabled={busy || !preview.length} onClick={send}>Post counts</button></div>
      </>
    );
  }
  return (
    <>
      <p className="mute">Type what is on the shelf and leave the rest empty. Count when the kitchen is quiet, because orders sent while you count change the expected stock.</p>
      <div className="row bar"><input type="search" placeholder="Search materials" aria-label="Search materials" value={q} onChange={(e) => setQ(e.target.value)} />
        {filled > 0 && <button type="button" className="danger" onClick={() => window.confirm('Clear every count on this sheet?') && save({})}>Clear</button>}
        <button type="button" className="primary" disabled={busy || !filled} onClick={compare}>Preview {filled} {filled === 1 ? 'count' : 'counts'}</button></div>
      <Loading state={state}>{(mats) => <Table rows={mats.filter((m) => `${m.name} ${m.group || ''}`.toLowerCase().includes(q.toLowerCase()))} empty={q ? `No material matches “${q}”.` : 'No materials yet.'} cols={[
        { label: 'Material', get: (m) => m.name }, { label: 'Group', get: (m) => m.group }, { label: 'Expected', num: true, get: (m) => `${m.stock} ${m.unit}` },
        { label: 'Counted', get: (m) => <input type="number" min="0" step="any" inputMode="decimal" aria-label={`${m.name} counted, ${m.unit}`} value={counts[m._id] ?? ''} onChange={(e) => save({ ...counts, [m._id]: e.target.value })} /> }]} />}</Loading>
    </>
  );
}
