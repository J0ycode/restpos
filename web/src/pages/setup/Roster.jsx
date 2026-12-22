import { useState } from 'react';
import { Copy, Plus, Trash2 } from 'lucide-react';
import { api, post, useData } from '../../api.js';
import { Dialog, Empty, Form, Loading, useAct, useApp } from '../../ui.jsx';
import { addDays, dayName, thisWeek, time12, TIMES } from './dates.js';
import { ShiftMarks, WeekPicker } from './shared.jsx';

export default function Roster() {
  const { toast } = useApp();
  const [from, setFrom] = useState(thisWeek);
  const [edit, setEdit] = useState(null);
  const [act, busy] = useAct();
  const state = useData(`/roster?from=${from}`);
  const days = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  const copy = () => act(async () => {
    const { count } = await post('/roster/copy', { from });
    toast(count ? `Copied ${count} ${count === 1 ? 'shift' : 'shifts'}` : 'Every day already has a shift');
    await state.reload();
  });
  const save = async (v) => {
    await api('PUT', '/roster', { ...v, userId: edit.user._id, date: edit.date });
    setEdit(null);
    await state.reload();
  };
  const remove = () => act(async () => {
    await api('DELETE', `/roster/${edit.shift._id}`);
    setEdit(null);
    await state.reload();
  });
  return (
    <>
      <WeekPicker from={from} onChange={setFrom}><button type="button" disabled={busy} onClick={copy}><Copy aria-hidden="true" />Copy the week before</button></WeekPicker>
      <p className="mute">Choose a day to plan a shift. Clock-in and clock-out times are compared with the plan, and differences of 10 minutes or less are ignored.</p>
      <Loading state={state}>{({ team, shifts, leave }) => (team.length ? (
        <div className="table-wrap"><table>
          <thead><tr><th scope="col">Name</th>{days.map((d) => <th key={d} scope="col">{dayName(d)}</th>)}</tr></thead>
          <tbody>{team.map((user) => (
            <tr key={user._id}><th scope="row">{user.name}</th>{days.map((date) => {
              const shift = shifts.find((s) => s.userId === user._id && s.date === date);
              const away = leave.some((l) => l.userId === user._id && l.from <= date && l.to >= date);
              const label = shift ? `${time12(shift.from)} to ${time12(shift.to)}` : 'Add';
              return (
                <td key={date}>
                  {(shift || !away) && <button type="button" className={shift ? '' : 'ghost mute'} aria-label={`${user.name}, ${dayName(date)}: ${shift ? label : 'add a shift'}`} onClick={() => setEdit({ user, date, shift })}>{!shift && <Plus aria-hidden="true" />}{label}</button>}
                  {shift ? <div>{shift.note && <small className="mute">{shift.note}</small>}<ShiftMarks marks={shift.marks} /></div> : away && <span className="tag">On leave</span>}
                </td>
              );
            })}</tr>
          ))}</tbody>
        </table></div>
      ) : <Empty>Add staff first.</Empty>)}</Loading>
      {edit && (
        <Dialog title={`${edit.user.name}, ${dayName(edit.date)}`} onClose={() => setEdit(null)}>
          <Form value={edit.shift} submit="Save shift" onSubmit={save} fields={[
            { name: 'from', label: 'Starts', type: 'select', required: true, initial: '10:00', options: TIMES },
            { name: 'to', label: 'Ends', type: 'select', required: true, initial: '18:00', options: TIMES, hint: 'An end time before the start time means the next day' },
            { name: 'note', label: 'Note' },
          ]}>{edit.shift && <button type="button" className="danger" disabled={busy} onClick={remove}><Trash2 aria-hidden="true" />Remove shift</button>}</Form>
        </Dialog>
      )}
    </>
  );
}
