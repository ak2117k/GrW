import { PerUserBrokerSessionFactory } from './per-user-broker-session.factory';

const STOP = { tradingsymbol: 'ABC-EQ', token: '11', qty: 48, trigger: 332.3, limit: 325.65 };
function run<T>(client: Record<string, unknown>, fn: (s: any) => Promise<T>): Promise<T> {
  return new PerUserBrokerSessionFactory(() => { throw new Error('no login'); }).borrow(client as never, 'C1', fn);
}

describe('GTT stops on a user session', () => {
  it('creates a delivery sell rule with the exact numbers', async () => {
    const createRule = jest.fn(async () => ({ status: true, message: 'SUCCESS', data: { id: 1000014 } }));
    expect(await run({ createRule }, (s) => s.createGtt(STOP))).toEqual({ status: 'PLACED', orderId: '1000014', message: 'SUCCESS' });
    expect(createRule).toHaveBeenCalledWith({ tradingsymbol: 'ABC-EQ', symboltoken: '11', exchange: 'NSE', producttype: 'DELIVERY', transactiontype: 'SELL', price: 325.65, qty: 48, disclosedqty: 48, triggerprice: 332.3, timeperiod: 365 });
  });
  it.each([
    ['Angel One says no', async () => ({ status: false, message: 'not allowed', errorcode: 'AB1' }), 'REJECTED'],
    ['the answer is empty', async () => ({}), 'UNCERTAIN'],
    ['there is no rule number', async () => ({ status: true, message: 'SUCCESS', data: null }), 'UNCERTAIN'],
    ['the call fails', async () => { throw new Error('cut off'); }, 'UNCERTAIN'],
  ])('when %s', async (_n, createRule, status) => {
    expect(await run({ createRule }, (s) => s.createGtt(STOP))).toMatchObject({ status });
  });
  it('cancels a rule by its number and stock', async () => {
    const cancelRule = jest.fn(async () => ({ status: true, data: null }));
    await run({ cancelRule }, (s) => s.cancelGtt('77', '11'));
    expect(cancelRule).toHaveBeenCalledWith({ id: '77', symboltoken: '11', exchange: 'NSE' });
  });
  it('gives the raw answers for one rule and for a page of rules', async () => {
    const ruleDetails = jest.fn(async () => ({ status: true, data: { status: 'NEW' } }));
    const ruleList = jest.fn(async () => ({ status: true, data: [] }));
    expect(await run({ ruleDetails }, (s) => s.getGttEnvelope('77'))).toEqual({ status: true, data: { status: 'NEW' } });
    await run({ ruleList }, (s) => s.listGttEnvelope(2));
    expect(ruleDetails).toHaveBeenCalledWith({ id: '77' });
    expect(ruleList).toHaveBeenCalledWith({ status: ['NEW', 'ACTIVE'], page: 2, count: 10 });
  });
});
