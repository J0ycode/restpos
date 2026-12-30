import { useEffect, useRef, useState } from 'react';
import { Minus, Plus, X } from 'lucide-react';
import { marked, priceLine } from '../../../../shared/billing.js';
import { post } from '../../api.js';
import { qrImage, upiLink } from '../../print.jsx';
import { Diet, rupees } from '../../ui.jsx';
import { Plate, Price } from './look.jsx';

export function GuestDialog({ title, sub, t, onClose, children }) {
  const ref = useRef();
  useEffect(() => {
    const from = document.activeElement;
    ref.current.showModal();
    return () => from?.focus?.({ preventScroll: true });
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { if (e.target === ref.current) { e.preventDefault(); onClose(); } }} onMouseDown={(e) => e.target === ref.current && onClose()}>
      <div className="dialog-in"><header><div><h2>{title}</h2>{sub && <p className="mute">{sub}</p>}</div><button type="button" className="round" aria-label={t.close} onClick={onClose}><X aria-hidden="true" /></button></header>{children}</div>
    </dialog>
  );
}
export const Qty = ({ qty, name, t, onChange }) => <span className="step"><button type="button" aria-label={`${t.less}: ${name}`} onClick={() => onChange(qty - 1)}>−</button><span>{qty}</span><button type="button" aria-label={`${t.more}: ${name}`} onClick={() => onChange(qty + 1)}>+</button></span>;

/** Size, add-ons, quantity and note for one dish. */
export function GuestChoose({ item, category, addons, markup, t, onAdd, onClose }) {
  const [variant, setVariant] = useState(item.variants?.[0]?.name);
  const [picked, setPicked] = useState([]);
  const [qty, setQty] = useState(1);
  const [note, setNote] = useState('');
  const groups = (item.addonGroupIds || []).map((id) => addons.find((g) => g._id === id)).filter(Boolean);
  const choice = { itemId: item._id, variant, addons: picked, qty, note };
  let line;
  try { line = priceLine(item, choice, addons, markup); } catch { line = null; }
  const toggle = (g, id) => setPicked((p) => {
    if (p.includes(id)) return p.filter((x) => x !== id);
    return [...(g.max === 1 ? p.filter((x) => !g.options.some((o) => o._id === x)) : p), id];
  });
  return (
    <GuestDialog title={item.name} t={t} onClose={onClose}>
      <div className="form">
        {item.photo && <div className="platter"><Plate dish={{ ...item, category }} /></div>}
        <div className="line-row"><p className="price"><Diet diet={item.diet} names={t.diets} /><Price paise={line?.unitPrice ?? marked(item.price, markup)} /></p>
          <div className="step"><button type="button" aria-label={`${t.less}: ${item.name}`} disabled={qty <= 1} onClick={() => setQty(qty - 1)}><Minus aria-hidden="true" /></button><output key={qty}>{qty}</output><button type="button" aria-label={`${t.more}: ${item.name}`} disabled={qty >= 50} onClick={() => setQty(qty + 1)}><Plus aria-hidden="true" /></button></div>
        </div>
        {item.contains && <ul className="contains">{item.contains.map((x) => <li key={x}>{x}</li>)}</ul>}
        {item.description && <p className="mute">{item.description}</p>}
        {item.variants?.length > 0 && <fieldset><legend>{t.size}</legend>{item.variants.map((v) => <label className="check" key={v.name}><input type="radio" name="size" checked={v.name === variant} onChange={() => setVariant(v.name)} />{v.name} · {rupees(marked(v.price, markup))}</label>)}</fieldset>}
        {groups.map((g) => <fieldset key={g._id}><legend>{g.name}{g.min > 0 && ` (${t.choose} ${g.min})`}</legend>{g.options.map((o) => <label className="check" key={o._id}><input type={g.min === 1 && g.max === 1 ? 'radio' : 'checkbox'} name={g._id} checked={picked.includes(o._id)} onChange={() => toggle(g, o._id)} />{o.name}{o.price > 0 && ` · ${rupees(marked(o.price, markup))}`}</label>)}</fieldset>)}
        <label className="field"><span>{t.kitchenNote} ({t.optional})</span><input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="end"><button type="button" className="primary" disabled={!line || !item.available} onClick={() => onAdd({ ...line, choice })}>{!item.available ? t.soldOut : line ? `${t.add} · ${rupees(line.unitPrice * qty)}` : t.chooseFirst}</button></div>
      </div>
    </GuestDialog>
  );
}

export function CallButtons({ base, t }) {
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const call = async (kind) => {
    setBusy(true);
    try {
      await post(`${base}/call`, { kind });
      setNote({ text: t.called });
    } catch (e) {
      setNote({ text: e.message, bad: true });
    } finally {
      setBusy(false);
    }
  };
  return <div className="calls"><div className="row"><button type="button" disabled={busy} onClick={() => call('staff')}>{t.callStaff}</button><button type="button" disabled={busy} onClick={() => call('bill')}>{t.askBill}</button></div><p role="status" className={note?.bad ? 'bad-text' : 'ok-text'}>{note?.text}</p></div>;
}

export function PayByUpi({ pay, name, t }) {
  const link = upiLink({ upiId: pay.upiId, name }, pay.amount, pay.note || name);
  const [qr, setQr] = useState(null);
  useEffect(() => {
    let live = true;
    qrImage(link).then((x) => live && setQr(x), () => live && setQr(null));
    return () => { live = false; };
  }, [link]);
  return <section className="card"><h2>{t.payUpi} · {rupees(pay.amount)}</h2><a className="button primary" href={link}>{t.payOpen}</a>{qr && <><p>{t.payScan}</p><img className="pay-qr" src={qr} alt={t.payUpi} /></>}<p><strong>{t.payConfirm}</strong></p></section>;
}
/** Leaves for the payment service's own page, so card details never touch this site. */
export function PayOnlineCard({ token, total, t }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      window.location.assign((await post(`/public/track/${token}/pay`)).url);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return <section className="card"><h2>{t.payOnline} · {rupees(total)}</h2><p>{t.payOnlineHow}</p><button type="button" className="primary" disabled={busy} aria-busy={busy} onClick={go}>{t.payOnline}</button>{error && <p className="bad-text" role="alert">{error}</p>}</section>;
}
