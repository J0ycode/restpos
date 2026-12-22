import { ChevronLeft, ChevronRight } from 'lucide-react';
import { clock } from '../../ui.jsx';
import { addDays, dayName } from './dates.js';

export const LEAVE = { pending: ['Waiting', 'gold'], approved: ['Approved', 'ok'], declined: ['Declined', 'bad'], cancelled: ['Cancelled', ''] };
export const LeaveTag = ({ leave }) => <span className={`tag ${LEAVE[leave.status][1]}`}>{LEAVE[leave.status][0]}{leave.status === 'approved' && (leave.paid ? ', paid' : ', unpaid')}</span>;

/** How a shift went, next to the clock-in and clock-out times. */
export function ShiftMarks({ marks: m }) {
  if (m.state === 'leave') return <span className="tag">On leave</span>;
  if (m.state === 'missed') return <span className="tag bad">Did not clock in</span>;
  if (m.state === 'notin') return <span className="tag bad">Not in yet</span>;
  if (m.state === 'planned') return null;
  return (
    <span className="row">
      {m.late > 0 && <span className="tag bad">{m.late} min late</span>}
      {m.early > 0 && <span className="tag">{m.early} min early</span>}
      {m.leftEarly > 0 && <span className="tag gold">Left {m.leftEarly} min early</span>}
      {!m.late && !m.early && !m.leftEarly && <span className="tag ok">On time</span>}
      <small className="mute">{clock(m.inAt)}{m.outAt ? ` to ${clock(m.outAt)}` : ', still in'}{m.breaks?.map((b) => `, away ${clock(b.from)} to ${clock(b.to)}`)}</small>
    </span>
  );
}
export function WeekPicker({ from, onChange, children }) {
  return (
    <div className="row bar">
      <button type="button" className="icon" aria-label="Week before" onClick={() => onChange(addDays(from, -7))}><ChevronLeft aria-hidden="true" /></button>
      <strong>{dayName(from)} to {dayName(addDays(from, 6))}</strong>
      <button type="button" className="icon" aria-label="Week after" onClick={() => onChange(addDays(from, 7))}><ChevronRight aria-hidden="true" /></button>
      {children}
    </div>
  );
}
