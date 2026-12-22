import { useState } from 'react';
import { Check, Circle, CircleCheck, Printer } from 'lucide-react';
import { Link } from 'react-router-dom';
import { post, useData } from '../../api.js';
import { Loading, useAct, useApp, when } from '../../ui.jsx';

const STEPS = {
  tax: ['Tax details', 'Add details', 'outlet'], tables: ['Tables', 'Add tables', 'tables'], menu: ['Menu', 'Open menu', '/menu'],
  staff: ['Staff accounts', 'Open team', '/team'], upi: ['UPI ID', 'Add UPI ID', 'outlet'], printer: ['Bill printer'],
};
export default function Checklist({ onTab }) {
  const { outlet, print } = useApp();
  const state = useData('/setup/checklist');
  const [tested, setTested] = useState(false);
  const [act, busy] = useAct();
  const test = () => {
    print(<section className="slip"><h1>{outlet.name}</h1><h2>Test page</h2><p>If you can read this, your printer is ready.</p><p>{when(new Date())}</p></section>);
    setTested(true);
  };
  const run = (path, body, done) => act(async () => { await post(path, body); await state.reload(); }, done);
  return (
    <Loading state={state}>{({ steps, left }) => (
      <section className="card">
        <h2>{left ? `${left} ${left === 1 ? 'step' : 'steps'} left before you open` : 'This outlet is ready'}</h2>
        <ul className="steps">{steps.map(({ key, done, skipped, detail }) => {
          const [title, label, to] = STEPS[key];
          return (
            <li key={key} className={done ? 'done' : ''}>
              <div className="page-head">
                <span className="step-name">{done ? <CircleCheck role="img" aria-label="Done" /> : <Circle role="img" aria-label={skipped ? 'Not needed' : 'To do'} />}<strong>{title}{skipped && !done && <> <span className="tag">Not needed</span></>}</strong><small className="mute">{detail}</small></span>
                <span className="row">
                  {!done && to?.startsWith('/') && <Link className="button" to={to}>{label}</Link>}
                  {!done && to && !to.startsWith('/') && <button type="button" onClick={() => onTab(to)}>{label}</button>}
                  {key === 'printer' && <button type="button" onClick={test}><Printer aria-hidden="true" />Print test page</button>}
                  {key === 'printer' && tested && !done && <button type="button" className="primary" disabled={busy} onClick={() => run('/setup/printer-checked', {}, 'Printer confirmed')}><Check aria-hidden="true" />It printed well</button>}
                  {!done && <button type="button" className="ghost" disabled={busy} onClick={() => run('/setup/checklist/skip', { key, skipped: !skipped })}>{skipped ? 'I need this' : 'Not needed'}</button>}
                </span>
              </div>
            </li>
          );
        })}</ul>
      </section>
    )}</Loading>
  );
}
