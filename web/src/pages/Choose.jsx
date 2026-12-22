import { useState } from 'react';
import { priceLine } from '../../../shared/billing.js';
import { Dialog, rupees } from '../ui.jsx';

export const needsChoice = (item) => item.variants?.length > 0 || item.addonGroupIds?.length > 0;

/** Pick a size, add-ons, quantity and note for one dish. */
export function Choose({ item, addons, markup, start = 1, onAdd, onClose }) {
  const [variant, setVariant] = useState(item.variants?.[0]?.name);
  const [picked, setPicked] = useState([]);
  const [qty, setQty] = useState(start);
  const [note, setNote] = useState('');
  const groups = (item.addonGroupIds || []).map((id) => addons.find((g) => g._id === id)).filter(Boolean);
  const choice = { itemId: item._id, variant, addons: picked, qty, note };
  let line, problem;
  try { line = priceLine(item, choice, addons, markup); } catch (e) { problem = e.message.replace(`${item.name}: c`, 'C'); }
  const toggle = (g, id) => setPicked((p) => {
    if (p.includes(id)) return p.filter((x) => x !== id);
    return [...(g.max === 1 ? p.filter((x) => !g.options.some((o) => o._id === x)) : p), id];
  });
  return (
    <Dialog title={item.name} onClose={onClose}>
      {item.variants?.length > 0 && <fieldset><legend>Size</legend>{item.variants.map((v) => <label className="check" key={v.name}><input type="radio" name="size" checked={v.name === variant} onChange={() => setVariant(v.name)} />{v.name} · {rupees(v.price)}</label>)}</fieldset>}
      {groups.map((g) => <fieldset key={g._id}><legend>{g.name}{g.min > 0 ? ` (choose ${g.min})` : ''}</legend>{g.options.map((o) => <label className="check" key={o._id}><input type={g.min === 1 && g.max === 1 ? 'radio' : 'checkbox'} name={g._id} checked={picked.includes(o._id)} onChange={() => toggle(g, o._id)} />{o.name}{o.price > 0 && ` · ${rupees(o.price)}`}</label>)}</fieldset>)}
      <label className="field"><span>Note for the kitchen (optional)</span><input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="spread"><Stepper qty={qty} onChange={(n) => setQty(Math.max(1, n))} name={item.name} />
        <button type="button" className="primary" disabled={!line} onClick={() => onAdd({ ...line, choice })}>{line ? `Add · ${rupees(line.unitPrice * qty)}` : problem}</button></div>
    </Dialog>
  );
}
/** Quantity with minus and plus, or typed. An empty box goes back to the old number, and 0 counts as removing. */
export function Stepper({ qty, onChange, name }) {
  const [text, setText] = useState(null);
  const type = (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 3);
    setText(digits);
    if (Number(digits) > 0) onChange(Number(digits));
  };
  const leave = () => {
    if (text && Number(text) === 0) onChange(0);
    setText(null);
  };
  return (
    <span className="step"><button type="button" aria-label={`One less ${name}`} onClick={() => onChange(qty - 1)}>−</button>
      <input type="text" inputMode="numeric" autoComplete="off" aria-label={`Quantity of ${name}`} value={text ?? qty} onFocus={(e) => e.target.select()} onChange={type} onBlur={leave} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } }} />
      <button type="button" aria-label={`One more ${name}`} onClick={() => onChange(qty + 1)}>+</button></span>
  );
}

/** Add a line to a draft, joining it with an identical one. */
export function addDraft(draft, line) {
  const key = (l) => JSON.stringify([l.choice.itemId, l.choice.variant, [...(l.choice.addons || [])].sort(), l.choice.note || '']);
  const i = draft.findIndex((l) => key(l) === key(line));
  if (i < 0) return [...draft, line];
  return draft.map((l, j) => (j === i ? { ...l, qty: l.qty + line.qty } : l));
}
/** What is left of a draft after taking away the dishes that already went. */
export function minusDraft(draft, gone) {
  const key = (l) => JSON.stringify([l.choice.itemId, l.choice.variant, [...(l.choice.addons || [])].sort(), l.choice.note || '']);
  return draft.map((l) => ({ ...l, qty: l.qty - gone.filter((x) => key(x) === key(l)).reduce((a, x) => a + x.qty, 0) })).filter((l) => l.qty > 0);
}
export const toChoices = (draft) => draft.map((l) => ({ ...l.choice, qty: l.qty }));
