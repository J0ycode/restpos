import { useState } from 'react';
import { api, post, useData } from '../api.js';
import { Ask, Loading, Page, Records, rupees, Table, Tabs, today, useAct, useApp, when } from '../ui.jsx';
import LeaveDesk from './setup/LeaveDesk.jsx';
import Roster from './setup/Roster.jsx';

const ROLES = { owner: 'Owner', manager: 'Manager', cashier: 'Cashier', captain: 'Captain', kitchen: 'Kitchen' };
const MARK = { present: 'P', half: '½', leave: 'L', off: 'O', absent: 'A' };
export default function Team() {
  const { outlets, user } = useApp();
  const [tab, setTab] = useState('staff');
  const [month, setMonth] = useState(today().slice(0, 7));
  const roles = Object.entries(ROLES).filter(([k]) => user.role === 'owner' || !['owner', 'manager'].includes(k));
  const pick = <input style={{ width: 'auto' }} type="month" aria-label="Month" value={month} max={today().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} />;
  return (
    <Page title="Team" actions={['attendance', 'payroll'].includes(tab) && pick}>
      <Tabs value={tab} onChange={setTab} tabs={[['staff', 'Staff'], ['roster', 'Shifts'], ['leave', 'Leave'], ['attendance', 'Attendance'], ['payroll', 'Salaries']]} />
      <div key={tab} className="form">
        {tab === 'staff' && <Records path="/staff" noun="staff member" cols={[{ label: 'Name', get: (u) => u.name }, { label: 'Role', get: (u) => ROLES[u.role] }, { label: 'Login ID', get: (u) => u.loginId }, { label: 'Phone', get: (u) => u.phone }, { label: 'Salary', num: true, get: (u) => (u.salary === undefined ? 'Hidden' : rupees(u.salary)) }, { label: 'Can sign in', get: (u) => (u.active ? 'Yes' : 'No') }]}
          fields={[{ name: 'name', label: 'Name', required: true }, { name: 'role', label: 'Role', type: 'select', required: true, options: roles }, { name: 'loginId', label: 'Login ID', required: true, hint: '3 to 30 letters or digits, no spaces. Staff type this to sign in.' }, { name: 'password', label: 'New password', type: 'password', keepEmpty: false, auto: 'new-password', hint: 'At least 10 characters. Needed for new staff.' }, { name: 'phone', label: 'Phone', type: 'tel' }, { name: 'salary', label: 'Monthly salary', type: 'money' }, { name: 'outletIds', label: 'Works at', type: 'multi', options: outlets.map((o) => [o._id, o.name]) }, { name: 'active', label: 'Can sign in', type: 'check', initial: true }]} />}
        {tab === 'roster' && <Roster />}
        {tab === 'leave' && <LeaveDesk />}
        {tab === 'attendance' && <Attendance month={month} />}
        {tab === 'payroll' && <Payroll month={month} />}
      </div>
    </Page>
  );
}
function Attendance({ month }) {
  const state = useData(`/attendance?month=${month}`);
  const [act] = useAct();
  const order = Object.keys(MARK);
  return <Loading state={state}>{({ team, marks, days }) => <>
    <p className="mute">Tap a day to change it. P present, ½ half day, L paid leave, O weekly off, A absent. Unmarked days are unpaid.</p>
    <div className="table-wrap att"><table><thead><tr><th>Name</th>{Array.from({ length: days }, (_, i) => <th key={i}>{i + 1}</th>)}</tr></thead><tbody>{team.map((u) => <tr key={u._id}><td>{u.name}</td>{Array.from({ length: days }, (_, i) => {
      const date = `${month}-${String(i + 1).padStart(2, '0')}`;
      const m = marks.find((x) => x.userId === u._id && x.date === date);
      return <td key={i}><button type="button" className={m?.status} disabled={date > today()} title={m?.inAt ? `In ${when(m.inAt)}${(m.breaks || []).map((b) => `, away ${when(b.from)} to ${when(b.to)}`).join('')}${m.outAt ? `, out ${when(m.outAt)}` : ''}` : undefined} aria-label={`${u.name}, ${date}: ${m?.status || 'not marked'}`} onClick={() => act(async () => { await api('PUT', '/attendance', { userId: u._id, date, status: order[(order.indexOf(m?.status) + 1) % order.length] }); await state.reload(); })}>{MARK[m?.status] || ''}</button></td>;
    })}</tr>)}</tbody></table></div>
  </>}</Loading>;
}
function Payroll({ month }) {
  const state = useData(`/payroll?month=${month}`);
  const [pay, setPay] = useState(null);
  return <><Loading state={state}>{(rows) => <Table rows={rows} empty="No staff with a salary." cols={[{ label: 'Name', get: (r) => r.name }, { label: 'Monthly salary', num: true, get: (r) => rupees(r.salary) }, { label: 'Paid days', num: true, get: (r) => r.days }, { label: 'Earned', num: true, get: (r) => rupees(r.payable) }, { label: 'Bonus', num: true, get: (r) => (r.paidAt ? rupees(r.bonus) : '') }, { label: 'Deduction', num: true, get: (r) => (r.paidAt ? rupees(r.deduction) : '') }, { label: 'Paid', num: true, get: (r) => (r.paidAt ? rupees(r.net) : <button type="button" onClick={() => setPay(r)}>Pay</button>) }]} />}</Loading>
    {pay && <Ask title={`Pay ${pay.name} for ${month}`} submit="Record payment" onClose={() => setPay(null)} fields={[{ name: 'bonus', label: 'Bonus', type: 'money' }, { name: 'deduction', label: 'Advance or deduction', type: 'money' }]} onSubmit={(v) => post('/payroll', { ...v, userId: pay.userId, month }).then(state.reload)} />}</>;
}
