import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { post, useData } from '../../api.js';
import { GuestHead, PlatePage } from './look.jsx';
import { GuestLoading, useText } from './text.jsx';

/** Opening the link changes nothing: chat apps open links to preview them. The guest has to press the button. */
export function StopOffers() {
  const { token } = useParams();
  const [t, picker] = useText();
  const state = useData(`/public/stop/${token}`);
  const [error, setError] = useState('');
  const stop = () => post(`/public/stop/${token}`).then(() => { setError(''); state.reload(); }, (e) => setError(e.message));
  return <main className="guest"><GuestLoading state={state} t={t}>{(d) => <>
    <GuestHead title={d.outlet} sub={t.stopTitle}>{picker}</GuestHead>
    <PlatePage>
      <p className="title long" role="status">{d.stopped ? t.stopped : t.stopAsk} <strong>{d.outlet}</strong></p>
      {error && <p className="bad-text" role="alert">{error}</p>}
      {!d.stopped && <button type="button" className="primary" onClick={stop}>{t.stopTitle}</button>}
    </PlatePage>
  </>}</GuestLoading></main>;
}
