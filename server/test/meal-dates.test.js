import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MEALS, addDays, at, endDate, isDue, isOpen, suggestCount, upcoming, weekdayOf, windowOf } from '../src/services/meal-dates.js';

const S = { notifyAt: '17:00', cutoff: '20:00', lunch: { createAt: '09:00', createUntil: '15:00' }, dinner: { createAt: '16:00', createUntil: '22:00' } };
const sub = { startDate: '2030-01-07', weekdays: [1, 2, 3, 4, 5, 6], meals: ['lunch'], mealCount: 6 }; // Starts on a Monday.

test('the cutoff is 8 PM in India on the day before', () => {
  assert.equal(isOpen(S, '2030-01-08', new Date('2030-01-07T14:29:00Z')), true); // 19:59
  assert.equal(isOpen(S, '2030-01-08', new Date('2030-01-07T14:30:00Z')), false); // 20:00
});

test('a skipped meal moves to the end, and Sundays are left out', () => {
  const now = new Date('2030-01-06T06:00:00Z');
  assert.equal(endDate(sub, [], '2030-01-07', now, S), '2030-01-12');
  assert.equal(endDate(sub, [{ date: '2030-01-08', meal: 'lunch', status: 'skipped' }], '2030-01-07', now, S), '2030-01-14');
});

test('made meals are used up', () => {
  const made = [{ date: '2030-01-07', meal: 'lunch', status: 'made' }];
  assert.equal(upcoming(sub, made, '2030-01-08', new Date('2030-01-07T12:00:00Z'), S).length, 5);
});

test('suggested lengths', () => {
  assert.equal(suggestCount('weekly', [1, 2, 3, 4, 5, 6], ['lunch', 'dinner']), 12);
  assert.equal(suggestCount('monthly', [1, 2, 3, 4, 5, 6], ['lunch']), 24);
});

test('dates step across month and year ends, and Sunday is 0', () => {
  assert.equal(addDays('2029-12-31', 1), '2030-01-01');
  assert.equal(addDays('2030-03-01', -1), '2030-02-28');
  assert.equal(weekdayOf('2030-01-06'), 0);
  assert.equal(weekdayOf('2030-01-07'), 1);
});

test('times are read as Indian time', () => {
  assert.equal(at('2030-01-07', '09:00').toISOString(), '2030-01-07T03:30:00.000Z');
  assert.deepEqual(windowOf(S, '2030-01-07', 'dinner'), { from: new Date('2030-01-07T10:30:00Z'), until: new Date('2030-01-07T16:30:00Z') });
});

test('a meal is due on its weekdays and meals, from the start date', () => {
  assert.deepEqual(MEALS, ['lunch', 'dinner']);
  assert.equal(isDue(sub, '2030-01-07', 'lunch'), true);
  assert.equal(isDue(sub, '2030-01-07', 'dinner'), false);
  assert.equal(isDue(sub, '2030-01-13', 'lunch'), false); // Sunday
  assert.equal(isDue(sub, '2030-01-05', 'lunch'), false); // Before the start date
});

test('lunch comes before dinner, and the meals left are never exceeded', () => {
  const both = { ...sub, meals: ['dinner', 'lunch'], mealCount: 3 };
  assert.deepEqual(upcoming(both, [], '2030-01-01', new Date('2030-01-01T00:00:00Z'), S), [
    { date: '2030-01-07', meal: 'lunch' }, { date: '2030-01-07', meal: 'dinner' }, { date: '2030-01-08', meal: 'lunch' },
  ]);
});

test('a meal whose window has ended is left out', () => {
  const next = (now) => upcoming(sub, [], '2030-01-07', new Date(now), S)[0].date;
  assert.equal(next('2030-01-07T09:29:00Z'), '2030-01-07'); // 14:59
  assert.equal(next('2030-01-07T09:30:00Z'), '2030-01-08'); // 15:00
});

test('with nothing left or no weekdays there is no end date', () => {
  const now = new Date('2030-01-06T06:00:00Z');
  assert.equal(endDate({ ...sub, mealCount: 0 }, [], '2030-01-07', now, S), null);
  assert.equal(endDate({ ...sub, weekdays: [] }, [], '2030-01-07', now, S), null);
});
