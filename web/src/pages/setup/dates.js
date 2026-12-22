import { today, when } from '../../ui.jsx';

export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const mondayOf = (date) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
export const thisWeek = () => mondayOf(today());
export const dayName = (date, opts = { weekday: 'short', day: 'numeric', month: 'short' }) => when(`${date}T00:00:00+05:30`, opts);
export const span = (a, b) => (a === b ? dayName(a) : `${dayName(a)} to ${dayName(b)}`);
export const time12 = (t) => when(`2000-01-01T${t}:00+05:30`, { hour: 'numeric', minute: '2-digit' });
export const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`).map((t) => [t, time12(t)]);
export const DAYS = [[1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday'], [4, 'Thursday'], [5, 'Friday'], [6, 'Saturday'], [0, 'Sunday']];
