import { LastClosed, nextDay, nextPeriod, periodOf } from '../src/services/closing.service';

/** Every period closed until nothing is left, as the service does. */
function run(first: string, today: string, last: LastClosed = { DAY: null, MONTH: null, YEAR: null }, final = false) {
  const done: string[] = [];
  for (let p = nextPeriod(last, first, today, final); p; p = nextPeriod(last, first, today, final)) {
    done.push(`${p.kind} ${p.start}`);
    last[p.kind] = p.end;
    if (done.length > 5000) throw new Error('endless');
  }
  return done;
}

describe('périodes à clôturer', () => {
  it('limites des mois et des années', () => {
    expect(periodOf('MONTH', '2028-02-10')).toEqual({ kind: 'MONTH', start: '2028-02-01', end: '2028-02-29' });
    expect(periodOf('MONTH', '2027-12-31').end).toBe('2027-12-31');
    expect(periodOf('YEAR', '2027-05-05')).toEqual({ kind: 'YEAR', start: '2027-01-01', end: '2027-12-31' });
    expect([nextDay('2027-02-28'), nextDay('2028-02-28'), nextDay('2027-12-31')]).toEqual(['2027-03-01', '2028-02-29', '2028-01-01']);
  });

  it('jamais le jour en cours, puis dans l’ordre', () => {
    expect(run('2027-01-30', '2027-01-30')).toEqual([]);
    expect(run('2027-01-30', '2027-02-02')).toEqual(['DAY 2027-01-30', 'DAY 2027-01-31', 'MONTH 2027-01-01', 'DAY 2027-02-01']);
    expect(run('2027-12-31', '2028-01-02')).toEqual(['DAY 2027-12-31', 'MONTH 2027-12-01', 'YEAR 2027-01-01', 'DAY 2028-01-01']);
    const all = run('2027-01-01', '2029-01-01');
    expect([all.length, all.filter((p) => p.startsWith('MONTH')).length, all.filter((p) => p.startsWith('YEAR')).length]).toEqual([365 + 366 + 24 + 2, 24, 2]);
  });

  it('reprend là où une interruption s’est produite', () => {
    expect(run('2027-12-30', '2028-01-01', { DAY: '2027-12-31', MONTH: null, YEAR: null })).toEqual(['MONTH 2027-12-01', 'YEAR 2027-01-01']);
    expect(run('2027-12-30', '2028-01-01', { DAY: '2027-12-31', MONTH: '2027-12-31', YEAR: null })).toEqual(['YEAR 2027-01-01']);
  });

  it('fermeture de l’entreprise : jour, mois et année en cours', () => {
    expect(run('2027-03-09', '2027-03-10', undefined, true)).toEqual(['DAY 2027-03-09', 'DAY 2027-03-10', 'MONTH 2027-03-01', 'YEAR 2027-01-01']);
    expect(run('2027-03-31', '2027-03-31', undefined, true)).toEqual(['DAY 2027-03-31', 'MONTH 2027-03-01', 'YEAR 2027-01-01']);
  });
});
