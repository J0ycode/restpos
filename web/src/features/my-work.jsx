import { useState } from 'react';
import { CalendarPlus, X } from 'lucide-react';
import { post, useData } from '../api.js';
import { addDays, dayName, span, thisWeek, time12 } from '../pages/setup/dates.js';
import { LeaveTag, ShiftMarks, WeekPicker } from '../pages/setup/shared.jsx';
import { Ask, Loading, Page, rupees, Table, Tabs, today, useAct, useApp, when } from '../ui.jsx';

export const nav = { path: '/my-work', label: 'My work', roles: ['manager', 'cashier', 'captain', 'kitchen'] };

export default function MyWork() {
  const [tab, setTab] = useState('shifts');
  return (
    <Page title="My work">
      <Tabs value={tab} onChange={setTab} tabs={[['shifts', 'Shifts'], ['leave', 'Leave'], ['pay', 'Payslips']]} />
      <div key={tab} className="form">
        {tab === 'shifts' && <Shifts />}
        {tab === 'leave' && <MyLeave />}
        {tab === 'pay' && <Payslips />}
      </div>
    </Page>
  );
}
function Shifts() {
  const [from, setFrom] = useState(thisWeek);
  const state = useData(`/my/shifts?from=${from}`);
  return (
    <>
      <WeekPicker from={from} onChange={setFrom} />
      <Loading state={state}>{({ shifts, leave }) => (
        <div className="cards">{Array.from({ length: 7 }, (_, i) => addDays(from, i)).map((date) => {
          const s = shifts.find((x) => x.date === date);
          const away = leave.some((l) => l.from <= date && l.to >= date);
          return (
            <section key={date} className="card">
              <div className="spread"><h2>{dayName(date, { weekday: 'long', day: 'numeric', month: 'short' })}</h2>{date === today() && <span className="tag gold">Today</span>}</div>
              {s ? <><p>{time12(s.from)} to {time12(s.to)}{s.note && <><br /><small className="mute">{s.note}</small></>}</p><ShiftMarks marks={s.marks} /></> : <p className="mute">{away ? 'On leave' : 'No shift planned'}</p>}
            </section>
          );
        })}</div>
      )}</Loading>
    </>
  );
}
function MyLeave() {
  const { toast } = useApp();
  const state = useData('/my/leave');
  const [asking, setAsking] = useState(false);
  const [act, busy] = useAct();
  return (
    <>
      <div className="row"><button type="button" className="primary" onClick={() => setAsking(true)}><CalendarPlus aria-hidden="true" />Ask for leave</button></div>
      <Loading state={state}>{(rows) => <Table rows={rows} empty="You have not asked for leave yet." cols={[
        { label: 'Days', get: (l) => span(l.from, l.to) }, { label: 'Reason', get: (l) => l.reason }, { label: 'Status', get: (l) => <LeaveTag leave={l} /> }, { label: 'Answer', get: (l) => l.answer },
        { label: 'Actions', num: true, get: (l) => l.status === 'pending' && <button type="button" disabled={busy} onClick={() => act(async () => { await post(`/my/leave/${l._id}/cancel`); await state.reload(); }, 'Request cancelled')}><X aria-hidden="true" />Cancel request</button> },
      ]} />}</Loading>
      {asking && <Ask title="Ask for leave" submit="Send request" onClose={() => setAsking(false)} onSubmit={async (v) => { await post('/my/leave', v); toast('Request sent'); await state.reload(); }}
        fields={[{ name: 'from', label: 'First day', type: 'date', required: true, initial: today() }, { name: 'to', label: 'Last day', type: 'date', required: true, initial: today() }, { name: 'reason', label: 'Reason', type: 'area', required: true }]} />}
    </>
  );
}
function Payslips() {
  return <Loading state={useData('/my/payslips')}>{(rows) => <Table rows={rows} empty="No payslips yet. They appear here when your salary is paid." cols={[
    { label: 'Month', get: (p) => dayName(`${p.month}-01`, { month: 'long', year: 'numeric' }) }, { label: 'Monthly salary', num: true, get: (p) => rupees(p.salary) }, { label: 'Paid days', num: true, get: (p) => p.days }, { label: 'Earned', num: true, get: (p) => rupees(p.payable) },
    { label: 'Bonus', num: true, get: (p) => rupees(p.bonus) }, { label: 'Deduction', num: true, get: (p) => rupees(p.deduction) }, { label: 'Received', num: true, get: (p) => <strong>{rupees(p.net)}</strong> }, { label: 'Paid on', get: (p) => when(p.paidAt, { day: 'numeric', month: 'short', year: 'numeric' }) },
  ]} />}</Loading>;
}
