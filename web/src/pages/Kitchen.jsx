import { useEffect, useRef, useState } from 'react';
import { post, useData } from '../api.js';
import { CHANNELS, chime, clock, Dialog, Empty, Loading, SearchBox, Tabs, TYPES, useAct, useApp } from '../ui.jsx';

const NEXT = { queued: 'preparing', preparing: 'ready', ready: 'served' };
const SAY = { queued: '', preparing: 'Cooking', ready: 'Ready' };

/** How many of each dish are still to be cooked, over every ticket shown. */
function toCook(tickets) {
  const sum = new Map();
  for (const l of tickets.flatMap((t) => t.lines).filter((x) => ['queued', 'preparing'].includes(x.status))) {
    const name = `${l.name} ${l.variant || ''}`.trim();
    sum.set(name, (sum.get(name) || 0) + l.qty);
  }
  return [...sum].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
function SoldOut({ station, onClose }) {
  const state = useData('/items');
  const [q, setQ] = useState('');
  const [act, busy] = useAct();
  const set = (i) => act(async () => { await post(`/items/${i._id}/availability`, { available: !i.available }); await state.reload(); }, i.available ? `${i.name} is sold out` : `${i.name} is back on sale`);
  return (
    <Dialog title={station ? `Sold out, ${station}` : 'Sold out'} onClose={onClose}>
      <p className="mute">A sold-out dish cannot be ordered at the counter, at the table or online until you put it back.</p>
      <SearchBox label="Search dishes" value={q} onChange={(e) => setQ(e.target.value)} />
      <Loading state={state}>{(all) => {
        const list = all.filter((i) => (!station || i.station === station) && i.name.toLowerCase().includes(q.toLowerCase())).sort((a, b) => a.available - b.available || a.name.localeCompare(b.name));
        if (!list.length) return <Empty>No dish matches.</Empty>;
        return <div className="form">{list.map((i) => <div className="spread" key={i._id}><span>{i.name} {!i.available && <span className="tag bad">Sold out</span>}</span><button type="button" disabled={busy} aria-label={`${i.available ? 'Mark sold out' : 'Back on sale'}: ${i.name}`} onClick={() => set(i)}>{i.available ? 'Mark sold out' : 'Back on sale'}</button></div>)}</div>;
      }}</Loading>
    </Dialog>
  );
}

export default function Kitchen() {
  const { outlet, may } = useApp();
  const state = useData('/kitchen');
  const [station, setStation] = useState('');
  const [selling, setSelling] = useState(false);
  const [, tick] = useState(0);
  const [act, busy] = useAct();
  const cook = may('manager', 'kitchen', 'captain');
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 15000); return () => clearInterval(t); }, []);
  // Meals made by the scheduled command reach no open screen by themselves. A tap reloads on its own, so this waits for it.
  const { reload } = state;
  useEffect(() => {
    const t = setInterval(() => { if (!busy && document.visibilityState === 'visible') reload(); }, 60000);
    return () => clearInterval(t);
  }, [reload, busy]);
  const known = useRef(null);
  useEffect(() => {
    if (!state.data) return;
    if (known.current && state.data.some((t) => !known.current.has(t.key))) chime();
    known.current = new Set(state.data.map((t) => t.key));
  }, [state.data]);
  const move = (t, lines, status) => act(async () => { await post(`/kitchen/${t.orderId}`, { lineIds: lines.map((l) => l._id), status }); await state.reload(); });
  return (
    <main className="kitchen">
      <div className="page-head"><h1>Kitchen</h1><Tabs value={station} onChange={setStation} tabs={[['', 'All stations'], ...outlet.stations.map((s) => [s, s])]} />{may('manager', 'cashier', 'kitchen') && <button type="button" onClick={() => setSelling(true)}>Sold out</button>}</div>
      <Loading state={state}>{(all) => {
        const list = all.filter((t) => !station || t.station === station);
        if (!list.length) return <Empty>Nothing to cook right now.</Empty>;
        const cooking = toCook(list);
        return <>{cooking.length > 0 && <section className="to-cook" aria-label="To cook now"><h2>To cook now</h2><ul>{cooking.map(([name, n]) => <li key={name}><b>{n}</b> {name}</li>)}</ul></section>}<div className="cards">{list.map((t) => {
          const mins = Math.max(0, Math.floor((Date.now() - new Date(t.sentAt)) / 60000));
          const done = t.lines.every((l) => l.status === 'ready');
          return (
            <article key={t.key} className={`kot-card ${done ? '' : mins >= 20 ? 'late' : mins >= 10 ? 'soon' : ''}`}>
              <header><div className="spread"><h2>{t.tableName || `#${t.number}`}</h2><strong>{mins} min</strong></div><div className="spread"><span>{TYPES[t.type]}{t.channel !== 'pos' && ` · ${CHANNELS[t.channel]}`}</span><span>KOT {t.kotNo} · {t.station || 'Nothing to cook'}</span></div></header>
              {t.offline && <p className="kot-note">Sold offline at {clock(t.offline.at)}. {t.offline.how === 'paper' ? `A paper ticket ${t.offline.ref} was printed. Do not cook it twice.` : 'Check that it was not cooked already.'}</p>}
              {t.lines.map((l) => <button type="button" key={l._id} className={`kot-item ${l.status}`} disabled={!cook || busy} onClick={() => move(t, [l], NEXT[l.status])}><strong>{l.qty}×</strong><span>{l.name} {l.variant}<small>{[l.combo && `Part of ${l.combo}`, ...l.addons.map((a) => a.name)].filter(Boolean).join(', ')}</small>{l.note && <em>{l.note}</em>}{SAY[l.status] && <small><strong>{SAY[l.status]}</strong></small>}</span></button>)}
              {cook && <button type="button" className="primary" disabled={busy} onClick={() => move(t, t.lines, done ? 'served' : 'ready')}>{done ? 'All served' : 'All ready'}</button>}
              {cook && done && t.station && <button type="button" className="ghost" disabled={busy} onClick={() => move(t, t.lines, 'preparing')}>Not ready yet</button>}
            </article>
          );
        })}</div></>;
      }}</Loading>
      {selling && <SoldOut station={station} onClose={() => setSelling(false)} />}
    </main>
  );
}
