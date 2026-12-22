import { useState } from 'react';
import { Undo2 } from 'lucide-react';
import { post, useData } from '../../api.js';
import { Ask, Loading, Table, useAct, useApp } from '../../ui.jsx';
import { span } from './dates.js';
import { LeaveTag } from './shared.jsx';

export default function LeaveDesk() {
  const { user } = useApp();
  const state = useData('/leave');
  const [open, setOpen] = useState(null);
  const [act, busy] = useAct();
  const withdraw = (l) => window.confirm(`Take back leave for ${l.name}? Attendance goes back to what it was.`) && act(async () => { await post(`/leave/${l._id}/withdraw`); await state.reload(); }, 'Leave taken back');
  const mine = (l) => l.userId === user._id && user.role !== 'owner';
  return (
    <>
      <Loading state={state}>{(rows) => <Table rows={rows} empty="No leave requests yet. Staff ask from their My work page." cols={[
        { label: 'Name', get: (l) => l.name }, { label: 'Days', get: (l) => span(l.from, l.to) }, { label: 'Reason', get: (l) => l.reason },
        { label: 'Status', get: (l) => <LeaveTag leave={l} /> }, { label: 'Decided by', get: (l) => l.decidedBy },
        { label: 'Actions', num: true, get: (l) => (mine(l) ? <span className="mute">Someone else decides this</span> : l.status === 'pending' ? <button type="button" onClick={() => setOpen(l)}>Decide</button> : l.status === 'approved' && <button type="button" disabled={busy} onClick={() => withdraw(l)}><Undo2 aria-hidden="true" />Take back</button>) },
      ]} />}</Loading>
      {open && <Ask title={`Leave for ${open.name}, ${span(open.from, open.to)}`} submit="Save decision" onClose={() => setOpen(null)} onSubmit={async (v) => { await post(`/leave/${open._id}/decide`, v); await state.reload(); }}
        fields={[{ name: 'decision', label: 'Decision', type: 'select', required: true, options: [['paid', 'Approve, paid'], ['unpaid', 'Approve, unpaid'], ['declined', 'Decline']], hint: 'Approved days are filled in on the attendance sheet' }, { name: 'answer', label: 'Message to them' }]} />}
    </>
  );
}
