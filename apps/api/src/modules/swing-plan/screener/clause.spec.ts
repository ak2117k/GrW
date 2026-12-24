import { checkCompany, readClause, sameClause } from './clause';

const P = 'yearly net profit/reported profit after tax';
const G = 'net profit/reported profit after tax';
const clause = `( {cash} (  daily close > 1 day ago close and market cap > 1500 and ${P} > 30 and ${P} > 1 year ago ${G} * 1.20 and weekly rsi( 14 ) < 80 and yearly return on net worth percentage > 10 ) )`;

describe('readClause', () => {
  it('takes the company rules out and keeps the price rules', () => {
    const c = readClause(clause);
    expect(c.company).toMatchObject([{ kind: 'CAP', value: 1500 }, { kind: 'PROFIT', value: 30 }, { kind: 'GROWTH', back: 1, times: 1.2 }]);
    expect(c.unchecked).toEqual(['yearly return on net worth percentage > 10']);
    expect(c.priceOnly).toBe('( {cash} ( daily close > 1 day ago close and weekly rsi( 14 ) < 80 and yearly return on net worth percentage > 10 ) )');
    expect(c.rules).toHaveLength(6);
  });
  it.each([
    ['an "or"', '( {cash} ( daily close > 5 or market cap > 1500 ) )'],
    ['a group inside', '( {cash} ( market cap > 1500 and ( {cash} ( daily close > 5 and daily open > 5 ) ) ) )'],
    ['only company rules', '( {cash} ( market cap > 1500 ) )'],
  ])('leaves it whole with %s', (_n, text) => {
    const c = readClause(text);
    expect(c.priceOnly).toBeNull();
    expect(c.company).toEqual([]);
    expect(c.unchecked.join()).toContain('market cap > 1500');
  });
  it('ignores spacing when comparing', () => {
    expect(sameClause('a  > 1 and b', 'a > 1 and b')).toBe(true);
    expect(sameClause('a > 1', 'a > 2')).toBe(false);
  });
});

describe('checkCompany', () => {
  const { company } = readClause(clause);
  const years = [{ usableFrom: '20250531', crore: 100 }, { usableFrom: '20260531', crore: 130 }];
  it('uses only results that were out on the day', () => {
    expect(checkCompany(company, '20260601', 2000, years)).toMatchObject({ result: 'PASS' });
    expect(checkCompany(company, '20260530', 2000, [{ usableFrom: '20240531', crore: 99 }, ...years])).toMatchObject({ result: 'FAIL', why: expect.stringContaining('not out yet') });
  });
  it('fails on the market cap of the day', () => expect(checkCompany(company, '20260601', 900, years)).toMatchObject({ result: 'FAIL', why: expect.stringContaining('900 crore') }));
  it('says when a figure is missing, but a certain failure wins', () => {
    expect(checkCompany(company, '20260601', null, years).result).toBe('UNKNOWN');
    expect(checkCompany(company, '20260601', 2000, years.slice(1)).result).toBe('UNKNOWN');
    expect(checkCompany(company, '20260601', null, [{ usableFrom: '20260531', crore: 10 }]).result).toBe('FAIL');
  });
});
