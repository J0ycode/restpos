import { useEffect } from 'react';
import { useData } from '../../api.js';
import { Loading, Records } from '../../ui.jsx';
import { DAYS, time12, TIMES } from './dates.js';

const dayText = (days) => (days.length === 7 ? 'Every day' : DAYS.filter(([d]) => days.includes(d)).map(([, n]) => n.slice(0, 3)).join(', '));

export default function Schedules() {
  const cats = useData('/categories');
  const now = useData('/menu-schedules/open');
  const { reload } = now;
  useEffect(() => {
    const timer = setInterval(reload, 60000);
    return () => clearInterval(timer);
  }, [reload]);
  return (
    <Loading state={cats}>{(list) => {
      const name = (id) => list.find((c) => c._id === id)?.name;
      const closed = now.data?.closed.map(name).filter(Boolean) || [];
      return (
        <>
          <p className="mute">A category in a schedule is on the menu only during its times. Categories in no schedule are always on. Times are Indian Standard Time, and an end time before the start time runs past midnight.</p>
          {now.data && <p>{closed.length ? <>Off the menu now: <strong>{closed.join(', ')}</strong></> : 'Every category is on the menu now.'}</p>}
          <Records path="/menu-schedules" noun="schedule" empty="No schedules yet, so the whole menu is always on."
            cols={[{ label: 'Name', get: (s) => s.name }, { label: 'Categories', get: (s) => s.categoryIds.map(name).filter(Boolean).join(', ') }, { label: 'Days', get: (s) => dayText(s.days) }, { label: 'Time', get: (s) => `${time12(s.from)} to ${time12(s.to)}` }, { label: 'Active', get: (s) => (s.active ? 'Yes' : 'No') }]}
            fields={[
              { name: 'name', label: 'Name', required: true, hint: 'For example breakfast' }, { name: 'active', label: 'Active', type: 'check', initial: true },
              { name: 'from', label: 'From', type: 'select', required: true, initial: '07:00', options: TIMES }, { name: 'to', label: 'Until', type: 'select', required: true, initial: '11:00', options: TIMES },
              { name: 'days', label: 'Days', type: 'multi', initial: DAYS.map(([d]) => d), options: DAYS }, { name: 'categoryIds', label: 'Categories', type: 'multi', options: list.map((c) => [c._id, c.name]) },
            ]} />
        </>
      );
    }}</Loading>
  );
}
