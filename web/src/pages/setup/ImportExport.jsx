import { useRef, useState } from 'react';
import { Check, Download, FileSpreadsheet } from 'lucide-react';
import { ApiError, getOutlet } from '../../api.js';
import { rupees, Table, useAct, useApp } from '../../ui.jsx';

async function sendCsv(path, file) {
  let res;
  try {
    res = await fetch(`/api${path}`, { method: 'POST', headers: { 'Content-Type': 'text/csv', 'x-outlet': getOutlet() }, body: file });
  } catch {
    throw new ApiError(0, 'No connection to the server');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) window.dispatchEvent(new Event('tk:signedout'));
  if (!res.ok) throw new ApiError(res.status, data.error || 'Something went wrong');
  return data;
}
const prices = (r) => (r.variants.length ? r.variants.map((v) => `${v.name} ${rupees(v.price)}`).join(', ') : r.price === undefined ? 'No change' : rupees(r.price));
const count = (n, noun) => `${n} ${n === 1 ? noun : `${noun}s`}`;

export default function ImportExport() {
  const { toast, outlet } = useApp();
  const [file, setFile] = useState(null);
  const [plan, setPlan] = useState(null);
  const [act, busy] = useAct();
  const input = useRef();
  const clear = () => {
    setFile(null);
    setPlan(null);
    input.current.value = '';
  };
  const choose = (f) => {
    setPlan(null);
    setFile(f || null);
    if (f) act(async () => setPlan(await sendCsv('/menu/import/preview', f)));
  };
  const save = () => act(async () => {
    const done = await sendCsv('/menu/import', file);
    toast(`${done.created} added, ${done.updated} updated`);
    clear();
  });
  return (
    <>
      <div className="two">
        <section className="card">
          <h2>Download your menu</h2>
          <p>One row for each item. Change it in a spreadsheet, save it as CSV and import it again. Recipes and add-on groups are not in the file.</p>
          <div className="row"><a className="button" href={`/api/menu/export?outlet=${outlet._id}`} download><Download aria-hidden="true" />Download menu</a><a className="button" href={`/api/menu/template?outlet=${outlet._id}`} download><FileSpreadsheet aria-hidden="true" />Download template</a></div>
        </section>
        <section className="card">
          <h2>Import a menu</h2>
          <p>An item with a code you already use is updated. Any other code adds a new item. Nothing is saved until you confirm.</p>
          <label className="field"><span>CSV file</span><input ref={input} type="file" accept=".csv,text/csv" disabled={busy} onChange={(e) => choose(e.target.files[0])} /><small>Write sizes like Half:120.00|Full:200.00</small></label>
        </section>
      </div>
      {file && !plan && busy && <p className="empty" role="status">Checking the file…</p>}
      {plan?.errors.length > 0 && (
        <section className="form" aria-live="polite">
          <h2 className="bad-text">{count(plan.errors.length, 'problem')} to fix</h2>
          <p className="mute">Nothing was saved. Fix these lines in your file, then choose it again.</p>
          <Table rows={plan.errors} cols={[{ label: 'Line', get: (e) => e.line }, { label: 'Column', get: (e) => e.column || 'Whole line' }, { label: 'Problem', get: (e) => e.message }]} />
        </section>
      )}
      {plan && !plan.errors.length && (
        <section className="form" aria-live="polite">
          <div className="page-head"><h2>{count(plan.create, 'new item')}, {count(plan.update, 'existing item')}</h2><div className="row"><button type="button" onClick={clear}>Cancel</button><button type="button" className="primary" disabled={busy} onClick={save}><Check aria-hidden="true" />Import {count(plan.rows.length, 'item')}</button></div></div>
          {plan.newCategories.length > 0 && <p>New categories: {plan.newCategories.join(', ')}</p>}
          <Table rows={plan.rows} cols={[{ label: 'Line', get: (r) => r.line }, { label: 'Action', get: (r) => <span className={r.action === 'add' ? 'tag ok' : 'tag'}>{r.action === 'add' ? 'Add' : 'Update'}</span> }, { label: 'Code', get: (r) => r.code }, { label: 'Item', get: (r) => r.name }, { label: 'Category', get: (r) => r.category }, { label: 'Price', num: true, get: prices }]} />
        </section>
      )}
    </>
  );
}
