import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Inbox, LoaderCircle, Pencil, Plus, RotateCw, Search, Trash2, X } from 'lucide-react';
import { patch, post, api, useData } from './api.js';

export const App = createContext(null);
export const useApp = () => useContext(App);

/* ---- formatting ---- */
export const rupees = (p, force) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: force || p % 100 ? 2 : 0 }).format((p || 0) / 100);
export const toPaise = (v) => Math.round(Number(v || 0) * 100);
export const today = (d = new Date()) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
export const when = (d, opts = { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', ...opts }) : '');
export const clock = (d) => when(d, { hour: 'numeric', minute: '2-digit' });
/** A plain date such as 2026-12-22, as people read it. Anything else is left alone. */
export const day = (d) => (/^\d{4}-\d\d-\d\d$/.test(d) ? when(`${d}T12:00:00+05:30`, { day: 'numeric', month: 'short', year: 'numeric' }) : d ?? '');
export const TYPES = { dinein: 'Dine in', pickup: 'Pickup', delivery: 'Delivery' };
export const CHANNELS = { pos: 'Counter', qr: 'Table QR', web: 'Website', zomato: 'Zomato', swiggy: 'Swiggy' };
export const orderName = (o) => o.tableName || `#${o.number}`;

/* ---- toasts ---- */
/** Two short notes, so a call or a new ticket is noticed when nobody is looking at the screen. */
let audio;
export function chime() {
  audio ||= new AudioContext();
  audio.resume().then(() => [660, 880].forEach((hz, i) => {
    const at = audio.currentTime + i * 0.2;
    const tone = audio.createOscillator();
    const level = audio.createGain();
    tone.frequency.value = hz;
    level.gain.setValueAtTime(0.2, at);
    level.gain.exponentialRampToValueAtTime(0.001, at + 0.35);
    tone.connect(level).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.35);
  })).catch(() => {});
}

export function useToasts() {
  const [list, set] = useState([]);
  const box = useRef();
  // A dialog covers everything on the page, so messages are lifted above it each time one appears.
  useEffect(() => {
    if (!list.length || !box.current?.showPopover) return;
    if (box.current.matches(':popover-open')) box.current.hidePopover();
    box.current.showPopover();
  }, [list]);
  const toast = useCallback((text, bad, ms) => {
    const id = Math.random();
    set((l) => [...l.slice(-3), { id, text, bad }]);
    setTimeout(() => set((l) => l.filter((t) => t.id !== id)), ms || (bad ? 6000 : 3000));
  }, []);
  const view = <div className="toasts" role="status" popover="manual" ref={box}>{list.map((t) => <div key={t.id} className={t.bad ? 'toast bad' : 'toast'}>{t.bad ? <CircleAlert aria-hidden="true" /> : <CircleCheck aria-hidden="true" />}{t.text}</div>)}</div>;
  return [toast, view];
}
/** Run an action once at a time and report failures. */
export function useAct() {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const act = useCallback(async (fn, done) => {
    if (lock.current) return undefined;
    lock.current = true;
    setBusy(true);
    try {
      const out = await fn();
      if (done) toast(done);
      return out ?? true;
    } catch (e) {
      toast(e.message, true);
      return undefined;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }, [toast]);
  return [act, busy];
}

/* ---- pieces ---- */
export function Dialog({ title, onClose, children, wide }) {
  const ref = useRef();
  useEffect(() => {
    const from = document.activeElement;
    ref.current.showModal();
    // Start on the first field, not on the close button. On a touch screen that would open the keyboard.
    if (window.matchMedia('(pointer: fine)').matches) [...ref.current.querySelectorAll('input,select,textarea,button')].find((e) => !e.disabled && !e.closest('header'))?.focus();
    return () => from?.focus?.({ preventScroll: true });
  }, []);
  return (
    <dialog ref={ref} className={wide ? 'wide' : ''} aria-label={title} onCancel={(e) => { if (e.target === ref.current) { e.preventDefault(); onClose(); } }} onMouseDown={(e) => e.target === ref.current && onClose()}>
      <div className="dialog-in">
        <header><h2>{title}</h2><button type="button" className="ghost icon" aria-label="Close" onClick={onClose}><X aria-hidden="true" /></button></header>
        {children}
      </div>
    </dialog>
  );
}
const DIETS = { veg: 'Vegetarian', nonveg: 'Non-vegetarian', egg: 'Contains egg' };
/** Guest pages pass the names in the guest's language. */
export const Diet = ({ diet, names = DIETS }) => <span className={`diet ${diet}`} role="img" aria-label={names[diet]} />;
export const Empty = ({ children, icon: Icon = Inbox }) => <div className="empty"><Icon aria-hidden="true" /><p>{children}</p></div>;
export const SearchBox = ({ label, ...props }) => <span className="search"><Search aria-hidden="true" /><input type="search" placeholder={label} aria-label={label} {...props} /></span>;
export function Page({ title, actions, children }) {
  return <main className="page"><div className="page-head"><h1>{title}</h1><div className="row">{actions}</div></div>{children}</main>;
}
export function Tabs({ tabs, value, onChange }) {
  return <div className="tabs" role="tablist">{tabs.map(([k, label]) => <button type="button" key={k} role="tab" aria-selected={k === value} onClick={() => onChange(k)}>{label}</button>)}</div>;
}
export function Loading({ state, children }) {
  if (state.data) return children(state.data);
  if (state.error) return <div className="empty"><CircleAlert aria-hidden="true" /><p>{state.error.message}</p><button type="button" onClick={state.reload}><RotateCw aria-hidden="true" />Try again</button></div>;
  return <div className="skeleton" role="status" aria-label="Loading"><i /><i /><i /><i /></div>;
}
export function Table({ cols, rows, empty = 'Nothing here yet.', foot }) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  return (
    <div className="table-wrap"><table>
      <thead><tr>{cols.map((c) => <th key={c.label} className={c.num ? 'num' : ''}>{c.label}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={r._id || r.userId || i}>{cols.map((c) => <td key={c.label} className={c.num ? 'num' : ''}>{c.get(r)}</td>)}</tr>)}</tbody>
      {foot}
    </table></div>
  );
}

/* ---- forms built from a field list ---- */
const blank = (f) => f.initial ?? { rows: [], multi: [], check: false }[f.type] ?? '';
const load = (f, v) => {
  if (v === undefined || v === null) return blank(f);
  if (f.type === 'money') return v / 100;
  if (f.type === 'rows') return v.map((r) => ({ _id: r._id, ...Object.fromEntries(f.fields.map((x) => [x.name, load(x, r[x.name])])) }));
  if (f.type === 'time') return new Date(new Date(v).getTime() + 330 * 60000).toISOString().slice(0, 16);
  return v;
};
const store = (f, v) => {
  if (f.type === 'money') return toPaise(v);
  if (f.type === 'number') return Number(v || 0);
  if (f.type === 'time') return new Date(`${v}:00+05:30`).toISOString();
  if (f.type === 'rows') return v.map((r) => ({ ...(r._id && f.keepId ? { _id: r._id } : {}), ...Object.fromEntries(f.fields.map((x) => [x.name, store(x, r[x.name])])) }));
  if (f.numeric) return Number(v);
  return v;
};
function Field({ f, value, onChange, bare }) {
  const label = f.label + (f.required ? '' : ' (optional)');
  const props = { value, required: f.required, 'aria-label': bare ? f.label : undefined, onChange: (e) => onChange(e.target.value) };
  if (f.type === 'check') return <label className="check"><input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />{f.label}</label>;
  if (f.type === 'multi') {
    return <fieldset><legend>{f.label}</legend>{f.options.length ? f.options.map(([k, l]) => <label key={k} className="check"><input type="checkbox" checked={value.includes(k)} onChange={(e) => onChange(e.target.checked ? [...value, k] : value.filter((x) => x !== k))} />{l}</label>) : <span className="mute">None set up yet</span>}</fieldset>;
  }
  if (f.type === 'rows') {
    const set = (i, k, v) => onChange(value.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
    return (
      <fieldset><legend>{f.label}</legend>{f.hint && <p className="mute">{f.hint}</p>}
        {value.map((r, i) => <div className="form-row" key={i}>{f.fields.map((x) => <Field key={x.name} bare f={x} value={r[x.name]} onChange={(v) => set(i, x.name, v)} />)}<button type="button" className="ghost icon" aria-label={`Remove row ${i + 1}`} onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 aria-hidden="true" /></button></div>)}
        <button type="button" onClick={() => onChange([...value, Object.fromEntries(f.fields.map((x) => [x.name, blank(x)]))])}><Plus aria-hidden="true" />{f.add || 'Add row'}</button>
      </fieldset>
    );
  }
  let input;
  if (f.type === 'select') input = <select {...props}><option value="" disabled={f.required}>{bare ? f.label : 'Choose'}</option>{f.options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>;
  else if (f.type === 'area') input = <textarea rows="2" {...props} />;
  else {
    const kind = { money: 'number', number: 'number', date: 'date', password: 'password', email: 'email', tel: 'tel', time: 'datetime-local', month: 'month' }[f.type] || 'text';
    input = <input type={kind} step={f.type === 'money' ? '0.01' : 'any'} min={kind === 'number' ? 0 : undefined} placeholder={bare ? f.label : undefined} autoComplete={f.auto || 'off'} {...props} />;
  }
  return bare ? input : <label className="field"><span>{label}{f.type === 'money' ? ' ₹' : ''}</span>{input}{f.hint && <small>{f.hint}</small>}</label>;
}
export function Form({ fields, value = {}, onSubmit, submit = 'Save', children }) {
  const [v, set] = useState(() => Object.fromEntries(fields.map((f) => [f.name, load(f, value[f.name])])));
  const [act, busy] = useAct();
  const shown = fields.filter((f) => !f.show || f.show(v));
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); act(() => onSubmit(Object.fromEntries(shown.filter((f) => f.required || f.keepEmpty !== false || v[f.name]).map((f) => [f.name, store(f, v[f.name])])))); }}>
      {shown.map((f) => <Field key={f.name} f={f} value={v[f.name]} onChange={(x) => set((s) => ({ ...s, [f.name]: x }))} />)}
      <div className="row end">{children}<button className="primary" disabled={busy} aria-busy={busy}>{busy && <LoaderCircle className="spin" aria-hidden="true" />}{submit}</button></div>
    </form>
  );
}
export const Ask = ({ title, fields, value, submit, onSubmit, onClose }) => <Dialog title={title} onClose={onClose}><Form fields={fields} value={value} submit={submit} onSubmit={async (v) => { await onSubmit(v); onClose(); }} /></Dialog>;

/** A complete list screen with search, add, edit and delete. */
export function Records({ path, noun, fields, cols, actions, canEdit = true, canDelete = canEdit, empty, toolbar, hide, toForm = (r) => r, fromForm = (v) => v }) {
  const state = useData(path);
  const { toast } = useApp();
  const [edit, setEdit] = useState(null);
  const [q, setQ] = useState('');
  const [act, busy] = useAct();
  const rows = useMemo(() => (state.data || []).filter((r) => !hide?.has(r._id)).filter((r) => !q || JSON.stringify([r.name, r.code, r.phone, r.category, r.note, r.area]).toLowerCase().includes(q.toLowerCase())), [state.data, q, hide]);
  const isNew = !edit?._id;
  return (
    <>
      <div className="row bar"><SearchBox label={`Search ${/[^aeiou]y$/.test(noun) ? `${noun.slice(0, -1)}ies` : `${noun}s`}`} value={q} onChange={(e) => setQ(e.target.value)} />{toolbar}{canEdit && <button type="button" className="primary" onClick={() => setEdit({})}><Plus aria-hidden="true" />Add {noun}</button>}</div>
      <Loading state={state}>{() => <Table rows={rows} empty={q ? `No ${noun} matches “${q}”.` : empty || `No ${/[^aeiou]y$/.test(noun) ? `${noun.slice(0, -1)}ies` : `${noun}s`} yet. Add the first one to get started.`} cols={[...cols, { label: 'Actions', num: true, get: (r) => <span className="row end">{actions?.(r, state.reload)}{canEdit && <button type="button" onClick={() => setEdit(r)}><Pencil aria-hidden="true" />Edit</button>}</span> }]} />}</Loading>
      {edit && (
        <Dialog title={`${isNew ? 'Add' : 'Edit'} ${noun}`} onClose={() => setEdit(null)} wide={fields.length > 7}>
          <Form fields={fields} value={toForm(edit)} onSubmit={async (values) => {
            const v = fromForm(values);
            if (isNew) await post(path, v);
            else await patch(`${path}/${edit._id}`, v);
            toast(isNew ? `Added ${noun}` : `Saved ${noun}`);
            setEdit(null);
            state.reload();
          }}>
            {!isNew && canDelete && path !== '/staff' && <button type="button" className="danger" disabled={busy} onClick={() => window.confirm(`Delete this ${noun}? This cannot be undone.`) && act(async () => { await api('DELETE', `${path}/${edit._id}`); setEdit(null); state.reload(); }, `Deleted ${noun}`)}><Trash2 aria-hidden="true" />Delete</button>}
          </Form>
        </Dialog>
      )}
    </>
  );
}
