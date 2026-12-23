import { daysAgo, monthRange } from '../src/dates';

// Times are given as local ones, so these hold in any time zone.
describe('dates', () => {
  afterEach(() => jest.useRealTimers());

  test.each([
    ['late in the evening', new Date(2026, 11, 31, 23, 30)],
    ['just after midnight', new Date(2026, 11, 31, 0, 5)],
  ])('today is the local day %s', (_, now) => {
    jest.useFakeTimers({ now });
    expect(daysAgo()).toBe('2026-12-31');
    expect(daysAgo(30)).toBe('2026-12-01');
    expect(daysAgo(-1)).toBe('2027-01-01');
    expect(monthRange()).toEqual({ startDate: '2026-12-01', endDate: '2026-12-31' });
  });
});
