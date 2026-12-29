/** Date rules for meal subscriptions. Dates are YYYY-MM-DD and times are HH:MM, both in Indian time. */
export const MEALS = ['lunch', 'dinner'];

export const addDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
export const weekdayOf = (date) => new Date(date).getUTCDay(); // 0 is Sunday.
export const at = (date, time) => new Date(`${date}T${time}:00+05:30`);

/** A meal can be changed until the cutoff on the day before it. */
export const isOpen = (settings, date, now = new Date()) => now < at(addDays(date, -1), settings.cutoff);
export const windowOf = (settings, date, meal) => ({ from: at(date, settings[meal].createAt), until: at(date, settings[meal].createUntil) });
export const isDue = (sub, date, meal) => date >= sub.startDate && sub.weekdays.includes(weekdayOf(date)) && sub.meals.includes(meal);

/** The meals still to come, in order. A skipped one is not used up, so it moves to the end. */
export function upcoming(sub, slots, from, now, settings) {
  const left = sub.mealCount - slots.filter((s) => s.status === 'made').length;
  const gone = new Set(slots.filter((s) => s.status === 'made' || s.status === 'skipped').map((s) => `${s.date} ${s.meal}`));
  const list = [];
  let date = from > sub.startDate ? from : sub.startDate;
  // The day limit ends the walk when no day is ever due.
  for (let day = 0; day < 400 && list.length < left; day++, date = addDays(date, 1)) {
    for (const meal of MEALS) {
      if (list.length < left && isDue(sub, date, meal) && !gone.has(`${date} ${meal}`) && now < windowOf(settings, date, meal).until) list.push({ date, meal });
    }
  }
  return list;
}

export const endDate = (sub, slots, from, now, settings) => upcoming(sub, slots, from, now, settings).at(-1)?.date ?? null;

/** How many meals one week, or four weeks, of these days comes to. */
export const suggestCount = (period, weekdays, meals) => weekdays.length * meals.length * (period === 'weekly' ? 1 : 4);
