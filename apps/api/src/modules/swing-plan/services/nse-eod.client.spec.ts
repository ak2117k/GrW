import { deflateRawSync } from 'zlib';
import { NseEodClient } from './nse-eod.client';

const HEAD = 'SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, LAST_PRICE, CLOSE_PRICE, AVG_PRICE, TTL_TRD_QNTY, TURNOVER_LACS, NO_OF_TRADES, DELIV_QTY, DELIV_PER\n';
const line = (sym: string, series: string, date = '15-Dec-2026') => `${sym}, ${series}, ${date}, 99, 100, 105, 98, 101, 102, 101.5, 5000, 5, 10, -, -`;
const filler = Array.from({ length: 1500 }, (_, i) => line(`S${i}`, 'EQ')).join('\n');
const client = (status: number, body: string | Buffer) => new NseEodClient(async () => new Response(new Uint8Array(Buffer.from(body)), { status }));

describe('NseEodClient', () => {
  it('reads EQ and BE stocks, once each', async () => {
    const r = await client(200, HEAD + [line('ABC', 'EQ'), line('ABC', 'BE'), line('XYZ', 'BE'), line('BOND', 'GS'), filler].join('\n')).dayFile('20261215');
    if (r.status !== 'OK') throw new Error(r.status);
    expect(r.rows).toHaveLength(1502);
    expect(r.rows[0]).toEqual({ symbol: 'ABC', o: 100, h: 105, l: 98, c: 102, avg: 101.5, v: 5000 });
    expect(r.rows.some((x) => x.symbol === 'BOND')).toBe(false);
  });
  it('rejects a file whose inside date is not the requested day', async () => expect(await client(200, HEAD + filler).dayFile('20261216')).toEqual({ status: 'WRONG_DATE' }));
  it('says not ready when NSE has no file', async () => expect(await client(404, '').dayFile('20261216')).toEqual({ status: 'NOT_READY' }));
  it('throws on a server error, so the day is tried again and not taken for a holiday', async () => expect(client(503, '').dayFile('20261216')).rejects.toThrow('503'));
  it('throws on a file that is cut short', async () => expect(client(200, HEAD + line('ABC', 'EQ')).dayFile('20261215')).rejects.toThrow('only 1 stocks'));

  it('reads changed names with their dates', async () =>
    expect(await client(200, 'NAME,OLD,NEW,DATE\nSmith, Jones Ltd,OLDCO,NEWCO,05-DEC-2026\n').renames()).toEqual([{ from: 'OLDCO', to: 'NEWCO', on: '20261205' }]));

  it('reads share counts from the zip', async () => {
    const csv = Buffer.from('Trade Date,Symbol,Series,Security Name,Category,Last Trade Date,Face Value(Rs.),Issue Size,Close,Market Cap\n01 DEC 2026,ABC,EQ,ABC LTD,Listed,01 DEC 2026, 5.00, 35286502, 180.10, 1\n');
    expect(await client(200, zip('mcap01122026.csv', csv)).shares('20261201')).toEqual(new Map([['ABC', 35286502]]));
  });
});

/** A one-file zip. */
function zip(name: string, data: Buffer): Buffer {
  const body = deflateRawSync(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(30 + name.length + body.length, 16);
  return Buffer.concat([local, Buffer.from(name), body, central, Buffer.from(name), end]);
}
