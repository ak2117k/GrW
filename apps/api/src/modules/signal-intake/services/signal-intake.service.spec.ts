import { Logger } from '@nestjs/common';
import { AssistBusyError } from '../../ai-assist/assist-slot';
import type { ClusterRow } from '../domain/cluster';
import type { LlmParseReply, VisionReply } from '../domain/llm-schema';
import { buildVocabulary } from '../domain/vocabulary';
import type { ClassRow, InfoRow, NewSignal } from '../repositories/signal-intake.repository';
import { parseSignalIntakeConfig } from '../signal-intake.config';
import { SignalIntakeService, textHash, type IntakeStore } from './signal-intake.service';
import type { SignalInfoLlm } from './signal-parse-llm.service';
import type { SignalVision } from './signal-vision.service';

/** In-memory stand-in for SignalIntakeRepository. */
function memStore() {
  const classes = new Map<string, ClassRow & { updatedAt: number; classVersion?: number | null }>();
  const infos = new Map<string, InfoRow>();
  const refs = new Map<string, number>([['NIFTY', 22400]]);
  const signals: Array<NewSignal & { id: string; clusterId: string | null }> = [];
  const clusters: ClusterRow[] = [];
  const texts = new Map<string, string>();
  let seq = 0;
  const store: IntakeStore = {
    classOf: async (id) => (classes.get(id) ?? null) as never,
    saveClass: async (row) => void classes.set(row.messageId, { ...row, updatedAt: seq++, classVersion: 2 }),
    saveInfo: async (row) => void infos.set(row.messageId, { ...(infos.get(row.messageId) ?? {}), ...row }),
    cachedInfoLlm: async (hash) => [...infos.values()].find((i) => i.textHash === hash && i.llmReply)?.llmReply ?? null,
    refCloses: async () => new Map(refs),
    reclassCandidates: async (take = 200) =>
      [...classes.values()]
        .filter((c) => !c.classVersion && (c.status === 'NOISE' || c.status === 'VIEW' || (c.status === 'LLM_SKIPPED' && c.parser === 'vision')))
        .slice(0, take)
        .map((c) => ({ ...c, reason: c.reason ?? null, parser: c.parser ?? null, llmResult: c.llmResult ?? null, signalId: c.signalId ?? null, updateKind: c.updateKind ?? null, attempts: c.attempts ?? 0 })),
    cachedLlm: async (hash) => [...classes.values()].reverse().find((c) => c.textHash === hash && c.llmResult)?.llmResult ?? null,
    cachedVision: async (sha) => [...classes.values()].reverse().find((c) => (c.llmResult as { imageSha256?: string } | undefined)?.imageSha256 === sha)?.llmResult ?? null,
    llmPending: async (since) => [...classes.values()].filter((c) => c.status === 'LLM_PENDING' && c.postedAt >= since).map((c) => ({ ...c, attempts: c.attempts ?? 0 })) as never,
    messageText: async (id) => texts.get(id) ?? null,
    duplicateOf: async (key, since) => signals.filter((s) => s.dedupKey === key && s.receivedAt >= since).at(-1)?.id ?? null,
    signalByMessage: async (id) => (signals.find((s) => s.messageId === id) ?? null) as never,
    createSignal: async (s) => {
      const id = `sig${signals.length + 1}`;
      signals.push({ ...s, id, clusterId: null });
      return id;
    },
    updateSignal: async (id, s) => void Object.assign(signals.find((x) => x.id === id)!, s),
    setSignalCluster: async (id, clusterId) => void (signals.find((x) => x.id === id)!.clusterId = clusterId),
    clusters: async (u, d, since) => clusters.filter((c) => c.underlying === u && c.direction === d && c.windowStart >= since),
    recentSignals: async (u, since) =>
      signals.filter((s) => s.underlying === u && s.receivedAt >= since).map((s) => ({ id: s.id, channelId: s.channelId, direction: s.direction, receivedAt: s.receivedAt, clusterId: s.clusterId })),
    createCluster: async (c) => {
      const id = `cl${clusters.length + 1}`;
      clusters.push({ ...c, id });
      return id;
    },
    updateCluster: async (c) => void Object.assign(clusters.find((x) => x.id === c.id)!, c),
    flagConflict: async (ids) => clusters.filter((c) => ids.includes(c.id)).forEach((c) => (c.conflict = true)),
    signalsByIds: async (ids) => signals.filter((s) => ids.includes(s.id)).reverse() as never,
    latestInChannel: async (ch, since) => signals.filter((s) => s.channelId === ch && s.receivedAt >= since).reverse() as never,
    backfilledImagesSince: async () => 0,
  };
  return { store, classes, signals, clusters, texts, infos, refs };
}

const vocab = buildVocabulary(['RELIANCE-EQ', 'TATAMOTORS-EQ', 'SBIN-EQ']);
const T0 = new Date('2026-10-23T04:30:00Z'); // Fri 10:00 IST

function make(o: { llm?: jest.Mock; master?: unknown[] | null; now?: Date; env?: Record<string, string>; vision?: SignalVision; infoLlm?: SignalInfoLlm; onEmit?: (e: string, p: unknown) => void } = {}) {
  const mem = memStore();
  const emitted: Array<[string, Record<string, unknown>]> = [];
  const llm = o.llm ?? jest.fn(async (): Promise<LlmParseReply> => ({ isSignal: false, signals: [] }));
  let now = o.now ?? new Date(T0.getTime() + 60_000);
  const svc = new SignalIntakeService(
    mem.store,
    { get: async () => vocab },
    { rows: async () => (o.master === undefined ? null : o.master) },
    { parse: llm },
    parseSignalIntakeConfig(o.env ?? {}),
    {
      emit: (e: string, p: unknown) => {
        o.onEmit?.(e, p);
        emitted.push([e, p as Record<string, unknown>]);
      },
    },
    () => now,
    o.vision,
    o.infoLlm,
  );
  const msg = (id: string, channelId: string, text: string, atMin = 0) => ({
    messageId: id, channelId, text, postedAt: new Date(T0.getTime() + atMin * 60_000), hasMedia: false,
  });
  return { svc, mem, emitted, llm, msg, setNow: (d: Date) => (now = d) };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('SignalIntakeService', () => {
  it('chatter is stored as NOISE with the pre-filter reason; no LLM, no event', async () => {
    const { svc, mem, emitted, llm, msg } = make();
    await svc.handle(msg('m1', 'A', 'Good morning traders 🙏'));
    await svc.handle(msg('m2', 'A', 'Join our VIP group, fees 4999, whatsapp 9876543210'));
    expect(mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'no-instrument' });
    expect(mem.classes.get('m2')).toMatchObject({ status: 'NOISE' });
    expect(llm).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it('a rule-parsed call → TradeSignal + cluster of one + signal.ready; expiry by the calendar rule without the master', async () => {
    const { svc, mem, emitted, llm, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140/160/200'));
    expect(llm).not.toHaveBeenCalled();
    expect(mem.signals).toHaveLength(1);
    expect(mem.signals[0]).toMatchObject({
      parser: 'rule', underlying: 'NIFTY', instrumentKind: 'CE', strike: 24000, side: 'BUY', direction: 'BULL', entryType: 'ABOVE',
      entryLow: 120, sl: 100, targets: [140, 160, 200], expiry: '2026-10-27', expirySource: 'rule', sessionDate: '2026-10-23', token: null,
    });
    expect(mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'rule', signalId: 'sig1' });
    expect(emitted).toEqual([['signal.ready', { signalId: 'sig1', clusterId: 'cl1', agreeCount: 1, conflict: false }]]);
  });

  it('master expiries + token are used when the master is available', async () => {
    const master = [
      { exch_seg: 'NFO', name: 'NIFTY', instrumenttype: 'OPTIDX', symbol: 'NIFTY27OCT2624000CE', expiry: '27OCT2026', strike: '2400000.000000', token: '111' },
      { exch_seg: 'NFO', name: 'NIFTY', instrumenttype: 'OPTIDX', symbol: 'NIFTY03NOV2624000CE', expiry: '03NOV2026', strike: '2400000.000000', token: '222' },
    ];
    const { svc, mem, msg } = make({ master });
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    expect(mem.signals[0]).toMatchObject({ expiry: '2026-10-27', expirySource: 'master', exchange: 'NFO', token: '111', tradingsymbol: 'NIFTY27OCT2624000CE' });
  });

  it('a second channel agreeing inside 30 min corroborates: agreeCount 2, the earlier signal is re-emitted', async () => {
    const { svc, mem, emitted, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    await svc.handle(msg('m2', 'B', 'Nifty 24100 CE buy 150-155 sl 130 target 180', 10));
    expect(mem.clusters).toHaveLength(1);
    expect(mem.clusters[0]).toMatchObject({ agreeCount: 2, channelIds: ['A', 'B'], conflict: false });
    expect(emitted.slice(1)).toEqual([
      ['signal.ready', { signalId: 'sig2', clusterId: 'cl1', agreeCount: 2, conflict: false }],
      ['signal.ready', { signalId: 'sig1', clusterId: 'cl1', agreeCount: 2, conflict: false }],
    ]);
  });

  it('an opposite call in the window flags conflict on both clusters', async () => {
    const { svc, mem, emitted, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    await svc.handle(msg('m2', 'B', 'BUY NIFTY 24000 PE ABOVE 90 SL 75 TGT 110', 5));
    expect(mem.clusters.map((c) => [c.direction, c.conflict])).toEqual([['BULL', true], ['BEAR', true]]);
    expect(emitted.at(-1)).toEqual(['signal.ready', { signalId: 'sig2', clusterId: 'cl2', agreeCount: 1, conflict: true }]);
  });

  it('dedup: a repost in the same channel and a repeated event never count twice', async () => {
    const { svc, mem, emitted, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140')); // same event twice
    await svc.handle(msg('m2', 'A', '🔥 Repeat: NIFTY 24000 CE buy above 120, SL 100, target 140', 3)); // repost
    expect(mem.signals).toHaveLength(1);
    expect(mem.classes.get('m2')).toMatchObject({ status: 'DUPLICATE', signalId: 'sig1' });
    expect(mem.clusters[0].agreeCount).toBe(1);
    expect(emitted).toHaveLength(1);
  });

  it('an edit corrects the stored signal in place, no new signal, no re-emit', async () => {
    const { svc, mem, emitted, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    await svc.handle({ ...msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 125 SL 105 TGT 150'), edited: true } as never);
    expect(mem.signals).toHaveLength(1);
    expect(mem.signals[0]).toMatchObject({ entryLow: 125, sl: 105, targets: [150] });
    expect(mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', reason: 'edited', textHash: textHash('BUY NIFTY 24000 CE ABOVE 125 SL 105 TGT 150') });
    expect(emitted).toHaveLength(1);
  });

  it('updates link to the channel’s earlier signal and emit signal.update (not a new signal)', async () => {
    const { svc, mem, emitted, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140/160'));
    await svc.handle(msg('m2', 'B', 'BUY BANKNIFTY 52000 PE ABOVE 300 SL 270 TGT 350', 1));
    await svc.handle(msg('m3', 'A', 'Target 1 done ✅✅', 20));
    await svc.handle(msg('m4', 'A', 'trail SL to cost', 21));
    await svc.handle(msg('m5', 'C', 'SL hit', 22)); // channel C never posted a call
    expect(mem.signals).toHaveLength(2);
    expect(mem.classes.get('m3')).toMatchObject({ status: 'UPDATE', updateKind: 'TARGET_HIT', signalId: 'sig1' });
    expect(mem.classes.get('m5')).toMatchObject({ status: 'UPDATE_ORPHAN' });
    const updates = emitted.filter(([e]) => e === 'signal.update').map(([, p]) => [p.signalId, p.kind, p.targetIndex]);
    expect(updates).toEqual([['sig1', 'TARGET_HIT', 1], ['sig1', 'TRAIL_SL', null]]);
  });

  it('an update naming a contract picks that signal, not just the latest', async () => {
    const { svc, mem, msg } = make();
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    await svc.handle(msg('m2', 'A', 'BUY BANKNIFTY 52000 PE ABOVE 300 SL 270 TGT 350', 2));
    await svc.handle(msg('m3', 'A', 'NIFTY 24000 CE SL hit', 30));
    expect(mem.classes.get('m3')).toMatchObject({ status: 'UPDATE', updateKind: 'SL_HIT', signalId: 'sig1' });
  });

  it('LLM fallback only for a pre-filter positive the rules cannot parse; result validated, cached by text hash', async () => {
    const reply: LlmParseReply = {
      isSignal: true,
      signals: [{ underlying: 'NIFTY', instrumentKind: 'CE', strike: 24000, expiry: null, side: 'BUY', entryType: 'AT', entryLow: 120, entryHigh: 120, sl: 100, targets: [150], qty: null, horizon: 'INTRADAY', confidence: 0.8 }],
    };
    const llm = jest.fn(async () => reply);
    const { svc, mem, emitted, msg } = make({ llm });
    const text = 'NIFTY 24000 CE 120 wala lelo, 100 ka stop, 150 tak jayega';
    await svc.handle(msg('m1', 'A', text));
    await flush();
    await svc.handle(msg('x', 'A', 'BUY NIFTY 24100 CE ABOVE 120 SL 100 TGT 140', 1)); // drain the chain
    expect(llm).toHaveBeenCalledTimes(1);
    expect(mem.signals[0]).toMatchObject({ parser: 'llm', entryType: 'AT', entryLow: 120, sl: 100, targets: [150], tags: ['LLM'] });
    expect(mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'llm' });
    expect(emitted[0]).toEqual(['signal.ready', expect.objectContaining({ signalId: 'sig1' })]);

    // Same text in another channel: served from the cache, no second call.
    await svc.handle(msg('m2', 'B', text, 2));
    expect(llm).toHaveBeenCalledTimes(1);
    expect(mem.classes.get('m2')).toMatchObject({ status: 'SIGNAL', parser: 'llm' });
  });

  it('LLM says not a signal → LLM_NOT_SIGNAL; an invalid extraction is refused', async () => {
    const llm = jest
      .fn()
      .mockResolvedValueOnce({ isSignal: false, signals: [] })
      .mockResolvedValueOnce({ isSignal: true, signals: [{ underlying: 'NIFTY', instrumentKind: 'CE', strike: 24000, side: 'BUY', entryType: 'AT', entryLow: 120, entryHigh: 120, sl: 130, targets: [], horizon: 'INTRADAY', confidence: 0.9 }] });
    const { svc, mem, msg } = make({ llm });
    await svc.handle(msg('m1', 'A', 'Nifty may bounce, buy only above 24050 and 24100 confirmation'));
    await flush();
    await svc.handle(msg('m2', 'A', 'NIFTY 24000 CE 120 wala lelo, 130 ka stop', 1));
    await flush();
    await svc.handle(msg('z', 'A', 'Good night', 2));
    expect(mem.classes.get('m1')).toMatchObject({ status: 'LLM_NOT_SIGNAL' });
    expect(mem.classes.get('m2')).toMatchObject({ status: 'LLM_NOT_SIGNAL', reason: expect.stringContaining('sl on the wrong side') });
    expect(mem.signals).toHaveLength(0);
  });

  it('no LLM when disabled, for history, or over the daily cap', async () => {
    const llm = jest.fn(async () => ({ isSignal: false, signals: [] }));
    const off = make({ llm, env: { SIGNAL_PARSE_LLM: 'off' } });
    await off.svc.handle(off.msg('m1', 'A', 'NIFTY 24000 CE 120 wala lelo, 100 ka stop'));
    expect(off.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED' });

    const old = make({ llm, now: new Date(T0.getTime() + 3 * 3_600_000) });
    await old.svc.handle(old.msg('m1', 'A', 'NIFTY 24000 CE 120 wala lelo, 100 ka stop'));
    expect(old.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: expect.stringContaining('too old') });

    const cap = make({ llm, env: { SIGNAL_PARSE_LLM_DAILY_CAP: '1' } });
    await cap.svc.handle(cap.msg('m1', 'A', 'NIFTY 24000 CE 120 wala lelo, 100 ka stop'));
    await flush();
    await cap.svc.handle(cap.msg('m2', 'A', 'BANKNIFTY 52000 PE 300 wala lelo, 270 ka stop', 1));
    expect(cap.mem.classes.get('m2')).toMatchObject({ status: 'LLM_SKIPPED', reason: expect.stringContaining('daily LLM cap') });
    expect(llm).toHaveBeenCalledTimes(1);
  });

  it('a busy shared slot leaves the message LLM_PENDING for the retry sweep', async () => {
    const llm = jest.fn().mockRejectedValueOnce(new AssistBusyError(45_000)).mockResolvedValueOnce({ isSignal: false, signals: [] });
    const { svc, mem, msg } = make({ llm });
    const text = 'NIFTY 24000 CE 120 wala lelo, 100 ka stop';
    mem.texts.set('m1', text);
    await svc.handle(msg('m1', 'A', text));
    await flush();
    await svc.handle(msg('z', 'A', 'Good night', 1));
    expect(mem.classes.get('m1')).toMatchObject({ status: 'LLM_PENDING', attempts: 1 });
    expect(await svc.retryPending()).toBe(1);
    await flush();
    await svc.handle(msg('z2', 'A', 'Good night', 2));
    expect(mem.classes.get('m1')).toMatchObject({ status: 'LLM_NOT_SIGNAL' });
    expect(llm).toHaveBeenCalledTimes(2);
  });

  it('history (older than SIGNAL_READY_MAX_AGE_MIN) is stored and clustered but not emitted to X', async () => {
    const { svc, mem, emitted, msg } = make({ now: new Date(T0.getTime() + 2 * 3_600_000) });
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    expect(mem.signals).toHaveLength(1);
    expect(emitted).toEqual([]);
  });

  it('SIGNAL_INTAKE=off does nothing', async () => {
    const { svc, mem, msg } = make({ env: { SIGNAL_INTAKE: 'off' } });
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    expect(mem.classes.size).toBe(0);
  });

  it('commentary is INFO (was VIEW): stored, no LLM, no event (prod 2026-10-23 Nifty IT post)', async () => {
    const { svc, mem, emitted, llm, msg } = make();
    await svc.handle(msg('m1', 'A', 'Nifty IT near resistance area. A monthly close above 33000- 33400 levels needed! Volatile time ahead!'));
    await svc.handle(msg('m2', 'A', 'NIFTY near resistance 26200, weekly close above 26200-26300 needed', 1));
    expect(mem.classes.get('m1')).toMatchObject({ status: 'INFO', reason: 'sector index (no derivatives)' });
    expect(mem.classes.get('m2')).toMatchObject({ status: 'INFO', reason: expect.stringContaining('info') });
    expect(mem.infos.get('m1')).toBeUndefined(); // a sector index has no tradeable item
    expect(mem.infos.get('m2')).toMatchObject({ items: [expect.objectContaining({ underlying: 'NIFTY', bias: 'NEUTRAL', levels: [26200, 26300] })] });
    expect(mem.signals).toHaveLength(0);
    expect(llm).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });
});

describe('SignalIntakeService — image posts (vision)', () => {
  const IMG = { kind: 'photo' as const, path: '/data/x.jpg', sha256: 'a'.repeat(64), mimeType: 'image/jpeg', bytes: 90_000 };
  const call = { underlying: 'CRUDEOIL', instrumentKind: 'CE', strike: 5600, expiry: null, side: 'BUY', entryType: 'ABOVE', entryLow: 142, entryHigh: 142, sl: 120, targets: [160, 180], qty: null, horizon: 'INTRADAY', confidence: 0.8 };

  function fakeVision(reply: VisionReply | (() => Promise<VisionReply>), o: { used?: number; unavailable?: string | null } = {}) {
    const classify = jest.fn(typeof reply === 'function' ? reply : async () => reply);
    const v = { unavailable: () => o.unavailable ?? null, usedSince: jest.fn(async () => o.used ?? 0), classify };
    return { v: v as SignalVision & typeof v, classify };
  }
  /** The stream-X events (signal.ready / signal.update); signal.vision.done is the AI reader's, not a signal. */
  const signalEvents = (m: ReturnType<typeof make>) => m.emitted.filter(([e]) => e !== 'signal.vision.done');
  const img = (m: ReturnType<typeof make>, id: string, ch: string, text = '', atMin = 0, media = IMG) => ({ ...m.msg(id, ch, text, atMin), hasMedia: true, media });

  it('an image-only call → vision SIGNAL → TradeSignal (tag VISION) + signal.ready', async () => {
    const { v, classify } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call] });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1)); // drain the chain
    expect(classify).toHaveBeenCalledWith('', IMG, { channelId: 'A' });
    expect(m.mem.signals[0]).toMatchObject({ parser: 'llm', underlying: 'CRUDEOIL', strike: 5600, sl: 120, tags: ['LLM', 'VISION'] });
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', llmResult: expect.objectContaining({ kind: 'SIGNAL', imageSha256: IMG.sha256 }) });
    expect(m.emitted[0]).toEqual(['signal.ready', expect.objectContaining({ signalId: 'sig1' })]);
  });

  it.each([
    ['VIEW', 'INFO'],
    ['INFO', 'INFO'],
    ['NOISE', 'NOISE'],
    ['UPDATE', 'UPDATE_ORPHAN'],
  ] as const)('kind %s is stored as %s and never emitted', async (kind, status) => {
    const { v } = fakeVision({ kind, isSignal: false, signals: [] });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A', 'Crude chart for today'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(m.mem.classes.get('m1')).toMatchObject({ status, parser: 'vision' });
    expect(m.mem.signals).toHaveLength(0);
    expect(signalEvents(m)).toEqual([]);
  });

  it('a caption that is itself a call is parsed by the rules; the image is still read for its description (audit 2026-11-27)', async () => {
    const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], description: 'NIFTY option chain screenshot' });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(classify).toHaveBeenCalledTimes(1);
    expect(m.mem.signals).toHaveLength(1);
    expect(m.mem.classes.get('m1')).toMatchObject({
      status: 'SIGNAL', parser: 'rule', signalId: 'sig1',
      llmResult: expect.objectContaining({ imageSha256: IMG.sha256, description: 'NIFTY option chain screenshot' }),
    });
  });

  it('cached by image sha256: the same image in another channel costs no second call', async () => {
    const { v, classify } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call] });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    await flush();
    await m.svc.handle(img(m, 'm2', 'B', '', 2));
    expect(classify).toHaveBeenCalledTimes(1);
    expect(m.mem.classes.get('m2')).toMatchObject({ status: 'SIGNAL' });
    expect(m.mem.clusters[0]).toMatchObject({ agreeCount: 2 });
  });

  it('daily cap counts ai_calls signal.vision rows since IST midnight; at the cap the image is skipped', async () => {
    const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }, { used: 120 });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    expect(v.usedSince).toHaveBeenCalledWith(new Date('2026-10-22T18:30:00Z'));
    expect(classify).not.toHaveBeenCalled();
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: 'daily vision cap 120 reached' });
  });

  it('the in-process count caps too when ai_calls lags (SIGNAL_VISION_DAILY_CAP=1)', async () => {
    const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] });
    const m = make({ vision: v, env: { SIGNAL_VISION_DAILY_CAP: '1' } });
    await m.svc.handle(img(m, 'm1', 'A'));
    await flush();
    await m.svc.handle(img(m, 'm2', 'A', '', 1, { ...IMG, sha256: 'b'.repeat(64) }));
    expect(classify).toHaveBeenCalledTimes(1);
    expect(m.mem.classes.get('m2')).toMatchObject({ status: 'LLM_SKIPPED', reason: expect.stringContaining('daily vision cap') });
  });

  it('images older than 60 min are never sent', async () => {
    const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] });
    const m = make({ vision: v, now: new Date(T0.getTime() + 61 * 60_000) });
    await m.svc.handle(img(m, 'm1', 'A'));
    expect(classify).not.toHaveBeenCalled();
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: expect.stringContaining('too old') });
  });

  describe('backfill: an image R missed and re-downloaded later', () => {
    it('an image-only post filed NOISE "empty" is read hours later; the call is stored but never traded', async () => {
      const { v, classify } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call] });
      const m = make({ vision: v, now: new Date(T0.getTime() + 5 * 3_600_000) });
      await m.svc.handle({ ...m.msg('m1', 'A', ''), hasMedia: true }); // the first delivery: no image saved
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE' });
      await m.svc.handle({ ...img(m, 'm1', 'A'), backfill: true });
      await flush();
      await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
      expect(classify).toHaveBeenCalledWith('', IMG, { channelId: 'A' });
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL' });
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'CRUDEOIL', tags: ['LLM', 'VISION'] });
      expect(m.emitted.filter((e) => e[0] === 'signal.ready')).toEqual([]); // old: never to the trader
    });

    it('a post already filed as a call or information is left alone; the live cap is not used', async () => {
      const { v, classify } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call] }, { used: 999 });
      const m = make({ vision: v, now: new Date(T0.getTime() + 5 * 3_600_000) });
      await m.svc.handle(m.msg('m2', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      await m.svc.handle({ ...img(m, 'm2', 'A'), backfill: true });
      expect(classify).not.toHaveBeenCalled();
      await m.svc.handle({ ...m.msg('m3', 'A', ''), hasMedia: true });
      await m.svc.handle({ ...img(m, 'm3', 'A'), backfill: true });
      await flush();
      expect(classify).toHaveBeenCalledTimes(1); // the live cap (999 used) does not block a backfill read
    });
  });

  it('transport unavailable: the image is skipped with the reason; the caption is still classified', async () => {
    const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }, { unavailable: 'SENTINEL_JUDGE=api but no ANTHROPIC_API_KEY' });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    await m.svc.handle(img(m, 'm2', 'A', 'Nifty IT near resistance, monthly close above 33000 needed', 1));
    expect(classify).not.toHaveBeenCalled();
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: expect.stringContaining('no ANTHROPIC_API_KEY') });
    expect(m.mem.classes.get('m2')).toMatchObject({ status: 'INFO' });
  });

  it('SIGNAL_VISION=off and no vision port behave like unavailable', async () => {
    const a = make({ env: { SIGNAL_VISION: 'off' }, vision: fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }).v });
    await a.svc.handle(img(a, 'm1', 'A'));
    expect(a.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: 'image not read: SIGNAL_VISION=off' });
    const b = make();
    await b.svc.handle(img(b, 'm1', 'A'));
    expect(b.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: 'image not read: no vision transport' });
  });

  it('a failed read is LLM_FAILED (parser vision) and is never retried as a text parse', async () => {
    const { v } = fakeVision(async () => {
      throw new Error('claude CLI: timed out');
    });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_FAILED', parser: 'vision', reason: expect.stringContaining('timed out') });
    expect(await m.svc.retryPending()).toBe(0);
    expect(m.llm).not.toHaveBeenCalled();
  });

  it('an invalid extraction from the image is refused', async () => {
    const { v } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [{ ...call, sl: 150 }] });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_NOT_SIGNAL', reason: expect.stringContaining('sl on the wrong side') });
    expect(signalEvents(m)).toEqual([]);
  });

  it('emits signal.vision.done after an image is read (after the class row is saved)', async () => {
    const savedAtEmit: Array<string | undefined> = [];
    const { v } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] });
    const m: ReturnType<typeof make> = make({
      vision: v,
      onEmit: (e, p) => {
        if (e === 'signal.vision.done') savedAtEmit.push(m.mem.classes.get((p as { messageId: string }).messageId)?.status);
      },
    });
    await m.svc.handle(img(m, 'm1', 'A', 'Crude chart for today'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(m.emitted).toEqual([
      ['signal.vision.done', { messageId: 'm1', channelId: 'A', postedAt: T0, text: 'Crude chart for today', reading: expect.objectContaining({ kind: 'NOISE', imageSha256: IMG.sha256 }) }],
    ]);
    expect(savedAtEmit).toEqual(['NOISE']);
  });

  describe('every read image carries its description to the message reader (prod 2026-11-27 Mr. P short-side post)', () => {
    const DESC = { description: 'NIFTY 15m chart, short active from ~25700, trailing stop 25720', instruments: ['NIFTY'], bias: 'BEAR' as const, levels: [{ kind: 'STOP' as const, price: 25720 }] };
    const doneOf = (m: ReturnType<typeof make>) => m.emitted.filter(([e]) => e === 'signal.vision.done').map(([, p]) => p as { reading: Record<string, unknown> | null; skipped?: string });

    const cases: Array<[string, VisionReply, string]> = [
      ['NOISE', { kind: 'NOISE', isSignal: false, signals: [] }, 'NOISE'],
      ['UPDATE', { kind: 'UPDATE', isSignal: false, signals: [] }, 'UPDATE_ORPHAN'],
      ['SIGNAL with no valid call', { kind: 'SIGNAL', isSignal: false, signals: [] }, 'LLM_NOT_SIGNAL'],
      ['INFO', { kind: 'INFO', isSignal: false, signals: [], items: [] }, 'INFO'],
    ];
    it.each(cases)('%s: the class is unchanged and vision.done carries the description', async (_n, reply, status) => {
      const { v } = fakeVision({ ...reply, ...DESC });
      const m = make({ vision: v });
      await m.svc.handle(img(m, 'm1', 'A', 'A small short side trade is active! Will trail now!'));
      await flush();
      await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
      expect(m.mem.classes.get('m1')).toMatchObject({ status, parser: 'vision' });
      expect(signalEvents(m)).toEqual([]);
      const done = doneOf(m);
      expect(done).toHaveLength(1);
      expect(done[0].skipped).toBeUndefined();
      expect(done[0].reading).toMatchObject({ kind: reply.kind, ...DESC, imageSha256: IMG.sha256 });
    });

    it('a SIGNAL image: the call as before, and vision.done carries the description too', async () => {
      const { v } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call], ...DESC });
      const m = make({ vision: v });
      await m.svc.handle(img(m, 'm1', 'A'));
      await flush();
      await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL' });
      expect(doneOf(m)[0].reading).toMatchObject({ kind: 'SIGNAL', description: DESC.description });
    });

    it('a cached read (same image again) still carries the stored description', async () => {
      const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
      const m = make({ vision: v });
      await m.svc.handle(img(m, 'm1', 'A', 'first'));
      await flush();
      await m.svc.handle(img(m, 'm2', 'B', 'second', 1));
      await flush();
      await m.svc.handle(m.msg('z', 'A', 'Good night', 2));
      expect(classify).toHaveBeenCalledTimes(1);
      expect(doneOf(m).map((d) => d.reading?.description)).toEqual([DESC.description, DESC.description]);
    });

    describe('Fix 4 (prod 2026-11-28 14:55 UTC "vision (cache)" row): a cached reply from before the describe schema is a miss', () => {
      // The 11-14 / 11-21 / 11-28 rows of sha 49d5da69…: kind NOISE, no description.
      const OLD = { kind: 'NOISE', isSignal: false, signals: [], imageSha256: IMG.sha256 };
      const seedOld = (m: ReturnType<typeof make>, llmResult: Record<string, unknown> = OLD) =>
        m.mem.store.saveClass({ messageId: 'old', channelId: 'X', postedAt: new Date(T0.getTime() - 86_400_000), textHash: 'hOld', status: 'NOISE', parser: 'vision', llmResult, reason: 'vision (llm): image is noise' });
      const drain = async (m: ReturnType<typeof make>, at = 5) => {
        await flush();
        await m.svc.handle(m.msg('z', 'A', 'Good night', at));
      };

      it('re-read once: the new row stores the description, vision.done carries it, the next repost is a cache hit', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'vision (re-read): image is noise', llmResult: expect.objectContaining({ description: DESC.description, descriptionSource: 'model' }) });
        expect(doneOf(m)[0].reading).toMatchObject({ description: DESC.description });
        await m.svc.handle(img(m, 'm2', 'B', '', 2));
        await drain(m, 6);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m2')).toMatchObject({ reason: 'vision (cache): image is noise' });
      });

      it('a describe-only read (caption decided the class) re-reads a stale cache too', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'rule', llmResult: expect.objectContaining({ description: DESC.description }) });
      });

      it('a backfilled image (the 14:55 row: posted 06:53, read 8 h later) re-reads a stale cache', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: v, now: new Date(T0.getTime() + 8 * 3_600_000) });
        await seedOld(m);
        await m.svc.handle({ ...img(m, 'm1', 'A'), backfill: true } as never);
        await drain(m, 8 * 60);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ llmResult: expect.objectContaining({ description: DESC.description }) });
      });

      it('the model still gives no description: a marked stand-in is stored, one re-read per process (no loop)', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], instruments: ['SENSEX'] });
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(m.mem.classes.get('m1')).toMatchObject({ llmResult: expect.objectContaining({ description: 'image showing SENSEX; the model gave no description', descriptionSource: 'stand-in' }) });
        await m.svc.handle(img(m, 'm2', 'B', '', 2));
        await drain(m, 6);
        expect(classify).toHaveBeenCalledTimes(1);
      });

      it('a stored stand-in does not block a later re-describe (a new process re-reads it)', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: v });
        await seedOld(m, { ...OLD, description: 'image; the model gave no description', descriptionSource: 'stand-in' });
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ llmResult: expect.objectContaining({ description: DESC.description, descriptionSource: 'model' }) });
      });

      it('a fresh (uncached) read with no description also stores the marked stand-in; describe off stores none', async () => {
        const { v } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] });
        const m = make({ vision: v });
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(m.mem.classes.get('m1')).toMatchObject({ llmResult: expect.objectContaining({ description: 'image; the model gave no description', descriptionSource: 'stand-in' }) });
        const off = make({ vision: fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }).v, env: { SIGNAL_VISION_DESCRIBE: 'off' } });
        await off.svc.handle(img(off, 'm1', 'A'));
        await drain(off);
        expect(off.mem.classes.get('m1')?.llmResult).not.toHaveProperty('description');
      });

      it('ruling: a re-read never changes the class — cached NOISE re-read as SIGNAL stays NOISE, no signal, no signal.ready', async () => {
        const { v, classify } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call], shownTime: '14:34', ...DESC });
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.signals).toHaveLength(0);
        expect(signalEvents(m)).toEqual([]);
        const row = m.mem.classes.get('m1');
        expect(row).toMatchObject({ status: 'NOISE', llmResult: expect.objectContaining({ kind: 'NOISE', isSignal: false, signals: [], description: DESC.description, levels: DESC.levels }) });
        expect(row?.llmResult).not.toHaveProperty('shownTime');
        expect(doneOf(m)[0].reading).toMatchObject({ kind: 'NOISE', isSignal: false, signals: [], description: DESC.description });
      });

      it('a duplicate delivery while the re-read is in flight is deduped (LLM_PENDING): one call, one vision.done', async () => {
        let release!: (r: VisionReply) => void;
        const { v, classify } = fakeVision(() => new Promise<VisionReply>((r) => (release = r)));
        const m = make({ vision: v });
        await seedOld(m);
        const post = img(m, 'm1', 'A');
        await m.svc.handle(post);
        await flush();
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_PENDING' });
        await m.svc.handle(post);
        await flush();
        release({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(doneOf(m)).toHaveLength(1);
        expect(doneOf(m)[0].reading).toMatchObject({ description: DESC.description });
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE' });
      });

      it('two back-to-back posts of the same stale image share one re-read; both get the description', async () => {
        let release!: (r: VisionReply) => void;
        const { v, classify } = fakeVision(() => new Promise<VisionReply>((r) => (release = r)));
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await m.svc.handle(img(m, 'm2', 'B', '', 1));
        await flush();
        expect(m.mem.classes.get('m2')).toMatchObject({ status: 'LLM_PENDING' });
        release({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        await drain(m);
        await flush();
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', llmResult: expect.objectContaining({ description: DESC.description }) });
        expect(m.mem.classes.get('m2')).toMatchObject({ status: 'NOISE', reason: 'vision (re-read): image is noise', llmResult: expect.objectContaining({ description: DESC.description }) });
        expect(doneOf(m).map((d) => d.reading?.description)).toEqual([DESC.description, DESC.description]);
      });

      it('a shared re-read that fails: the second post gets the old cached reply', async () => {
        let fail!: (e: Error) => void;
        const { v } = fakeVision(() => new Promise<VisionReply>((_r, j) => (fail = j)));
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await m.svc.handle(img(m, 'm2', 'B', '', 1));
        await flush();
        fail(new Error('claude CLI: timed out'));
        await drain(m);
        await flush();
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'vision (cache): image is noise' });
        expect(m.mem.classes.get('m2')).toMatchObject({ status: 'NOISE', reason: 'vision (cache): image is noise' });
        expect(doneOf(m)).toHaveLength(2);
      });

      /** The store's next LLM_PENDING save for `id` throws once (a DB blip). */
      const failPendingOnce = (m: ReturnType<typeof make>, id: string) => {
        const save = m.mem.store.saveClass.bind(m.mem.store);
        let armed = true;
        m.mem.store.saveClass = (async (row: Parameters<typeof save>[0]) => {
          if (armed && row.messageId === id && row.status === 'LLM_PENDING') {
            armed = false;
            throw new Error('db down');
          }
          return save(row);
        }) as typeof save;
      };

      it('the LLM_PENDING save throws on the shared re-read path: the message is not stuck; a later delivery is processed', async () => {
        let release!: (r: VisionReply) => void;
        const { v, classify } = fakeVision(() => new Promise<VisionReply>((r) => (release = r)));
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        failPendingOnce(m, 'm2');
        await expect(m.svc.handle(img(m, 'm2', 'B', '', 1))).rejects.toThrow('db down');
        await m.svc.handle(img(m, 'm2', 'B', '', 1));
        await flush();
        expect(m.mem.classes.get('m2')).toMatchObject({ status: 'LLM_PENDING' });
        release({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        await drain(m);
        await flush();
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m2')).toMatchObject({ status: 'NOISE', reason: 'vision (re-read): image is noise' });
      });

      it('the LLM_PENDING save throws before a re-read is sent: the message, the spend and the sha are released; a later delivery re-reads', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: v, env: { SIGNAL_VISION_DAILY_CAP: '1' } });
        await seedOld(m);
        failPendingOnce(m, 'm1');
        await expect(m.svc.handle(img(m, 'm1', 'A'))).rejects.toThrow('db down');
        expect(classify).not.toHaveBeenCalled();
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'vision (re-read): image is noise', llmResult: expect.objectContaining({ description: DESC.description }) });
      });

      it.each([
        ['too old for a live read', { now: new Date(T0.getTime() + 61 * 60_000) }, undefined],
        ['the daily cap is reached', {}, 120],
      ] as const)('a re-read that cannot run (%s) falls back to the old cached reply, never LLM_SKIPPED', async (_why, o, used) => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC }, { used });
        const m = make({ vision: v, ...o });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m, 62);
        expect(classify).not.toHaveBeenCalled();
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'vision (cache): image is noise' });
        expect(doneOf(m)[0].reading).toMatchObject({ kind: 'NOISE' });
      });

      it('a describe-only re-read past the 70% reserve falls back to the old cached reply', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC }, { used: 84 });
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
        await drain(m);
        expect(classify).not.toHaveBeenCalled();
        expect(doneOf(m)).toEqual([expect.objectContaining({ reading: expect.objectContaining({ kind: 'NOISE', imageSha256: IMG.sha256 }) })]);
      });

      it('a failed re-read falls back to the old cached reply, never LLM_FAILED', async () => {
        const { v, classify } = fakeVision(async () => {
          throw new Error('claude CLI: timed out');
        });
        const m = make({ vision: v });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).toHaveBeenCalledTimes(1);
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'vision (cache): image is noise' });
        expect(doneOf(m)).toEqual([expect.objectContaining({ reading: expect.objectContaining({ kind: 'NOISE' }) })]);
      });

      it.each([
        ['SIGNAL_VISION_DESCRIBE=off', { env: { SIGNAL_VISION_DESCRIBE: 'off' } }, true],
        ['the provider rejected the describe schema (sticky legacy)', {}, false],
      ] as const)('no describe path (%s): the old cached reply is a hit', async (_why, o, describes) => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: Object.assign(v, { describes: () => describes }), ...o });
        await seedOld(m);
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).not.toHaveBeenCalled();
        expect(m.mem.classes.get('m1')).toMatchObject({ reason: 'vision (cache): image is noise' });
      });

      it('a described reading nested under `image` on an LLM-parse row is a cache hit', async () => {
        const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [], ...DESC });
        const m = make({ vision: v });
        await seedOld(m, { isSignal: true, signals: [], image: { ...OLD, ...DESC }, description: DESC.description, imageSha256: IMG.sha256 });
        await m.svc.handle(img(m, 'm1', 'A'));
        await drain(m);
        expect(classify).not.toHaveBeenCalled();
        expect(doneOf(m)[0].reading).toMatchObject({ kind: 'NOISE', description: DESC.description });
      });
    });
  });

  it('a vision call emits signal.ready, then signal.vision.done', async () => {
    const { v } = fakeVision({ kind: 'SIGNAL', isSignal: true, signals: [call] });
    const m = make({ vision: v });
    await m.svc.handle(img(m, 'm1', 'A'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(m.emitted.map(([e]) => e)).toEqual(['signal.ready', 'signal.vision.done']);
  });

  describe('signal.vision.done with no reading (the image is not / could not be read)', () => {
    const skipped = (m: ReturnType<typeof make>) => m.emitted.filter(([e]) => e === 'signal.vision.done').map(([, p]) => p);

    it('a caption that is a call with vision unavailable: the call as before, then vision.done(skipped) with the caption', async () => {
      const { v, classify } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }, { unavailable: 'SENTINEL_JUDGE=bedrock cannot carry images' });
      const m = make({ vision: v });
      await m.svc.handle(img(m, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      expect(classify).not.toHaveBeenCalled();
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'rule' });
      expect(m.emitted.map(([e]) => e)).toEqual(['signal.ready', 'signal.vision.done']);
      expect(skipped(m)).toEqual([
        { messageId: 'm1', channelId: 'A', postedAt: T0, text: 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', reading: null, skipped: 'image not read: SENTINEL_JUDGE=bedrock cannot carry images' },
      ]);
    });

    it('daily vision cap reached → LLM_SKIPPED as before, then vision.done(skipped)', async () => {
      const { v } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }, { used: 120 });
      const m = make({ vision: v });
      await m.svc.handle(img(m, 'm1', 'A', 'Crude chart'));
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED', reason: 'daily vision cap 120 reached' });
      expect(skipped(m)).toEqual([expect.objectContaining({ reading: null, text: 'Crude chart', skipped: 'daily vision cap 120 reached' })]);
    });

    it('vision off, too old, and a failed read each emit vision.done(skipped)', async () => {
      const off = make({ env: { SIGNAL_VISION: 'off' } });
      await off.svc.handle(img(off, 'm1', 'A'));
      expect(skipped(off)).toEqual([expect.objectContaining({ reading: null, skipped: 'image not read: SIGNAL_VISION=off' })]);

      const old = make({ vision: fakeVision({ kind: 'NOISE', isSignal: false, signals: [] }).v, now: new Date(T0.getTime() + 5 * 3_600_000) });
      await old.svc.handle(img(old, 'm1', 'A'));
      expect(old.mem.classes.get('m1')).toMatchObject({ status: 'LLM_SKIPPED' });
      expect(skipped(old)).toEqual([expect.objectContaining({ reading: null, skipped: 'image too old for the model' })]);

      const failed = make({
        vision: fakeVision(async () => {
          throw new Error('claude CLI: timed out');
        }).v,
      });
      await failed.svc.handle(img(failed, 'm1', 'A'));
      await flush();
      await failed.svc.handle(failed.msg('z', 'A', 'Good night', 1));
      expect(failed.mem.classes.get('m1')).toMatchObject({ status: 'LLM_FAILED' });
      expect(skipped(failed)).toEqual([expect.objectContaining({ reading: null, skipped: expect.stringContaining('vision failed: claude CLI: timed out') })]);
    });

    it('a text post never emits vision.done', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'Good morning traders'));
      await m.svc.handle(m.msg('m2', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      expect(skipped(m)).toEqual([]);
    });
  });

  describe('ingestImageSetup (chart-screenshot setups, IMAGE_SETUPS=signal)', () => {
    const setup = {
      underlying: 'NIFTY', instrumentKind: 'PE' as const, strike: 23200, expiryHint: { day: 3, month: 11, year: 2026 }, side: 'SELL' as const,
      entryType: 'AT' as const, entryLow: 87.55, entryHigh: 87.55, sl: 100.5, targets: [48], qty: null, horizon: 'INTRADAY' as const, tags: ['IMAGE_SETUP'], confidence: 0.85,
    };
    const TEXT = '[image] SELL NIFTY 23200 PE 03NOV AT 87.55 SL 100.5 T 48';

    it('takes the text calls\' path: TradeSignal (rawText [image] …, tag IMAGE_SETUP) + cluster + SIGNAL class + signal.ready', async () => {
      const { v } = fakeVision({ kind: 'NOISE', isSignal: false, signals: [] });
      const m = make({ vision: v });
      const evt = img(m, 'm1', 'A', 'Sell this');
      await m.svc.handle(evt);
      await flush();
      const id = await m.svc.ingestImageSetup(evt, setup, TEXT);
      expect(id).toBe('sig1');
      expect(m.mem.signals[0]).toMatchObject({ rawText: TEXT, tags: ['IMAGE_SETUP'], side: 'SELL', instrumentKind: 'PE', strike: 23200, sl: 100.5, targets: [48], expiry: '2026-11-03' });
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', signalId: 'sig1' });
      expect(signalEvents(m)).toEqual([['signal.ready', expect.objectContaining({ signalId: 'sig1', agreeCount: 1 })]]);
    });

    it('a message already a call is left alone; a late generic vision reply never overwrites the image-setup call', async () => {
      let release!: (r: VisionReply) => void;
      const { v } = fakeVision(() => new Promise<VisionReply>((r) => (release = r)));
      const m = make({ vision: v });
      const evt = img(m, 'm1', 'A');
      await m.svc.handle(evt); // generic vision read pending
      expect(await m.svc.ingestImageSetup(evt, setup, TEXT)).toBe('sig1');
      release({ kind: 'NOISE', isSignal: false, signals: [] });
      await flush();
      await m.svc.handle(m.msg('z', 'A', 'Good night', 1)); // drain the chain
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', signalId: 'sig1' });
      expect(await m.svc.ingestImageSetup(evt, setup, TEXT)).toBeNull();
      expect(m.mem.signals).toHaveLength(1);
    });

    it('the image-setup early exit emits vision.done(skipped) so the AI reader still reads the post', async () => {
      let release!: (r: VisionReply) => void;
      const { v } = fakeVision(() => new Promise<VisionReply>((r) => (release = r)));
      const m = make({ vision: v });
      const evt = img(m, 'm1', 'A', 'Sell this');
      await m.svc.handle(evt);
      await m.svc.ingestImageSetup(evt, setup, TEXT);
      release({ kind: 'NOISE', isSignal: false, signals: [] });
      await flush();
      await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
      expect(m.emitted.filter(([e]) => e === 'signal.vision.done')).toEqual([
        ['signal.vision.done', expect.objectContaining({ messageId: 'm1', text: 'Sell this', reading: null, skipped: expect.stringContaining('chart-setup reader') })],
      ]);
    });
  });
});

describe('SignalIntakeService — INFO / RECAP (owner 2026-10-24)', () => {
  const EX = {
    crude: 'AGAR CRUDE OIL AISE HE CHALTA RAHA TOH 110-120$ DUR NAHI   NIFTY 21000 SE DUR NAHI   CRUDE OIL KO RUKNA PADEGA',
    oi: 'Mai khud put lene wala tha   But mai kabhi OI k against nahi jata  22400 pe itna heavy tha k put me ghuse he nahi aur ye natak hua up me toh bach gya',
    caption: '22400 ki put oi dekho 3x hai . matlab ye sab upar fakne k liye aye hai',
    usoil: "I don't want to put you in tension but if US oil keep on rising thn 22000 ke niche you'll see a panic selling and it will be brutal 😞. Next few months are real test...",
    recap: 'Live Analysis of 23th OCT\nBANKNIFTY 52000CE 180 TO 260\nMIDCP 13100CE 109 TO 70',
  };
  const fakeInfoLlm = (reply: unknown = { isInfo: true, items: [] }, used = 0) => {
    const info = jest.fn(async () => reply as never);
    return { port: { info, usedSince: jest.fn(async () => used) } as SignalInfoLlm, info };
  };

  it('the four owner examples are INFO with items (crude + NIFTY = 2 items), the recap is RECAP; no LLM, no event', async () => {
    const { port, info } = fakeInfoLlm();
    const { svc, mem, emitted, llm, msg } = make({ infoLlm: port });
    await svc.handle(msg('m1', 'A', EX.crude));
    await svc.handle(msg('m2', 'A', EX.oi, 1));
    await svc.handle(msg('m3', 'A', EX.usoil, 2));
    await svc.handle(msg('m4', 'A', EX.recap, 3));
    for (const id of ['m1', 'm2', 'm3']) expect(mem.classes.get(id)).toMatchObject({ status: 'INFO', parser: 'rule' });
    expect(mem.classes.get('m4')).toMatchObject({ status: 'RECAP' });
    expect(mem.infos.get('m1')?.items).toEqual([
      { underlying: 'CRUDEOIL', bias: 'BULL', levels: [110, 120], targetLevel: 110, oi: null, condition: null, horizon: null, kind: 'VIEW' },
      { underlying: 'NIFTY', bias: 'BEAR', levels: [21000], targetLevel: 21000, oi: null, condition: { driver: 'CRUDE', direction: 'UP' }, horizon: null, kind: 'VIEW' },
    ]);
    expect(mem.infos.get('m2')?.items).toEqual([expect.objectContaining({ underlying: 'NIFTY', bias: 'BULL', oi: { strike: 22400, side: 'PE', note: 'put OI heavy → support' } })]);
    expect(mem.infos.get('m3')?.items).toEqual([expect.objectContaining({ underlying: 'NIFTY', bias: 'BEAR', levels: [22000], condition: { driver: 'CRUDE', direction: 'UP' }, horizon: 'MONTHS' })]);
    expect(mem.infos.get('m1')).toMatchObject({ extractor: 'rule', sessionDate: '2026-10-23', channelId: 'A' });
    expect(info).not.toHaveBeenCalled();
    expect(llm).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    expect(mem.signals).toHaveLength(0);
  });

  it('an image whose caption carries the view is INFO from the caption; the image is read for its description only', async () => {
    const classify = jest.fn(async (): Promise<VisionReply> => ({ kind: 'SIGNAL', isSignal: true, signals: [], description: 'NIFTY put OI bars' }));
    const vision = { unavailable: () => null, usedSince: jest.fn(async () => 0), classify } as unknown as SignalVision;
    const m = make({ vision });
    const media = { kind: 'photo' as const, path: '/x.jpg', sha256: 'c'.repeat(64), mimeType: 'image/jpeg', bytes: 1000 };
    await m.svc.handle({ ...m.msg('m1', 'A', EX.caption), hasMedia: true, media });
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(classify).toHaveBeenCalledTimes(1);
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'INFO', parser: 'rule', llmResult: expect.objectContaining({ description: 'NIFTY put OI bars', imageSha256: media.sha256 }) });
    expect(m.mem.signals).toHaveLength(0);
    expect(m.emitted.filter(([e]) => e === 'signal.vision.done').map(([, p]) => (p.reading as { description?: string }).description)).toEqual(['NIFTY put OI bars']);
    expect(m.mem.infos.get('m1')?.items).toEqual([
      { underlying: 'NIFTY', bias: 'BULL', levels: [22400], targetLevel: null, oi: { strike: 22400, side: 'PE', note: 'put OI 3x → support' }, condition: null, horizon: null, kind: 'VIEW' },
    ]);
  });

  it('a vision INFO reply stores the model items (extractor llm)', async () => {
    const reply = { kind: 'INFO', isSignal: false, signals: [], items: [{ underlying: 'NIFTY', bias: 'BEAR', levels: [22000], targetLevel: null, oiStrike: null, oiSide: null, oiNote: null, conditionDriver: null, conditionDirection: null, horizon: 'DAYS' }] };
    const vision = { unavailable: () => null, usedSince: jest.fn(async () => 0), classify: jest.fn(async () => reply) } as unknown as SignalVision;
    const m = make({ vision });
    await m.svc.handle({ ...m.msg('m1', 'A', 'chart dekho'), hasMedia: true, media: { kind: 'photo' as const, path: '/y.jpg', sha256: 'd'.repeat(64), mimeType: 'image/jpeg', bytes: 1000 } });
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'INFO', parser: 'vision' });
    expect(m.mem.infos.get('m1')).toMatchObject({ extractor: 'llm', items: [expect.objectContaining({ underlying: 'NIFTY', bias: 'BEAR', horizon: 'DAYS' })] });
  });

  it('real noise and ads stay NOISE, even when an ad names NIFTY', async () => {
    const { svc, mem, msg } = make();
    const noise = ['Good morning guys 🙏🏻 Have a great weekend', "OCT BATCH is open … What's app us", 'TODAY BIG OFFER … paid group', 'JOIN EVENING LIVE: youtube', 'LAST 15 DAYS PNL 46,60,239 ++ PROFIT BOOK', 'NIFTY 1000 points jackpot — join premium'];
    for (const [i, t] of noise.entries()) await svc.handle(msg(`n${i}`, 'A', t, i));
    for (let i = 0; i < noise.length; i++) expect(mem.classes.get(`n${i}`)).toMatchObject({ status: 'NOISE' });
    expect(mem.infos.size).toBe(0);
  });

  it('the cheap-LLM fallback runs only when the detector says INFO and no item has a bias; cached by text; validated', async () => {
    const reply = { isInfo: true, items: [{ underlying: 'NIFTY', bias: 'BEAR', levels: [22000], targetLevel: null, oiStrike: null, oiSide: null, oiNote: null, conditionDriver: null, conditionDirection: null, horizon: null }] };
    const { port, info } = fakeInfoLlm(reply);
    const { svc, mem, msg } = make({ infoLlm: port });
    await svc.handle(msg('b1', 'A', 'Banknifty bearish below 51000')); // has a bias → no LLM
    expect(info).not.toHaveBeenCalled();
    await svc.handle(msg('m1', 'A', 'Nifty 22000 pe kya hoga dekhte hai', 1)); // INFO, no bias → LLM
    await flush();
    await svc.handle(msg('z', 'A', 'Good night', 2));
    expect(info).toHaveBeenCalledTimes(1);
    expect(mem.infos.get('m1')).toMatchObject({ extractor: 'llm', items: [expect.objectContaining({ underlying: 'NIFTY', bias: 'BEAR' })], llmReply: reply });
    expect(mem.classes.get('m1')).toMatchObject({ status: 'INFO', parser: 'llm', reason: expect.stringContaining('llm (llm)') });
    await svc.handle(msg('m2', 'B', 'Nifty 22000 pe kya hoga dekhte hai', 3)); // same text: the cache
    expect(info).toHaveBeenCalledTimes(1);
    expect(mem.infos.get('m2')).toMatchObject({ extractor: 'llm' });
  });

  it('no INFO LLM for posts older than 6 h, when off, or over SIGNAL_INFO_LLM_DAILY_CAP (counted from ai_calls)', async () => {
    const text = 'Nifty 22000 pe kya hoga dekhte hai';
    const a = fakeInfoLlm();
    const old = make({ infoLlm: a.port, now: new Date(T0.getTime() + 7 * 3_600_000) });
    await old.svc.handle(old.msg('m1', 'A', text));
    const off = make({ infoLlm: a.port, env: { SIGNAL_INFO_LLM: 'off' } });
    await off.svc.handle(off.msg('m1', 'A', text));
    expect(a.info).not.toHaveBeenCalled();
    expect(old.mem.classes.get('m1')).toMatchObject({ status: 'INFO' });
    const b = fakeInfoLlm(undefined, 60);
    const cap = make({ infoLlm: b.port });
    await cap.svc.handle(cap.msg('m1', 'A', text));
    expect(b.port.usedSince).toHaveBeenCalledWith(new Date('2026-10-22T18:30:00Z'));
    expect(b.info).not.toHaveBeenCalled();
    expect(cap.mem.infos.get('m1')).toMatchObject({ extractor: 'rule', items: [expect.objectContaining({ underlying: 'NIFTY', bias: null })] });
  });

  it('a reference close decides "X se dur nahi": without one the index item stays unbiased and the LLM is asked', async () => {
    const { port, info } = fakeInfoLlm({ isInfo: false, items: [] });
    const m = make({ infoLlm: port });
    m.mem.refs.clear();
    await m.svc.handle(m.msg('m1', 'A', 'Sensex 80000 se dur nahi'));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(info).toHaveBeenCalledTimes(1);
    expect(m.mem.infos.get('m1')).toMatchObject({ extractor: 'rule', items: [expect.objectContaining({ underlying: 'SENSEX', bias: null, targetLevel: 80000 })] });
  });

  it('market talk the rules cannot place is NOISE until the cheap LLM calls it INFO (items stored) or not information', async () => {
    const text = 'Bank nifty driving market up is delusional \n\nThe weakest sector is Bank Nifty now\nFollowed by Reliance';
    const item = (underlying: string) => ({ underlying, bias: 'BEAR', levels: [], targetLevel: null, oiStrike: null, oiSide: null, oiNote: null, conditionDriver: null, conditionDirection: null, horizon: null });
    const yes = fakeInfoLlm({ isInfo: true, items: [item('BANKNIFTY'), item('RELIANCE')] });
    const m = make({ infoLlm: yes.port });
    await m.svc.handle(m.msg('m1', 'A', text));
    await flush();
    await m.svc.handle(m.msg('z', 'A', 'Good night', 1));
    expect(yes.info).toHaveBeenCalledTimes(1);
    expect(m.mem.classes.get('m1')).toMatchObject({ status: 'INFO', parser: 'llm', reason: expect.stringContaining('unsure: names an instrument; llm (llm): 2 item(s)') });
    expect(m.mem.infos.get('m1')).toMatchObject({ extractor: 'llm', items: [expect.objectContaining({ underlying: 'BANKNIFTY', bias: 'BEAR' }), expect.objectContaining({ underlying: 'RELIANCE', bias: 'BEAR' })] });

    const no = fakeInfoLlm({ isInfo: false, items: [] });
    const n = make({ infoLlm: no.port });
    await n.svc.handle(n.msg('m1', 'A', 'Ajao sath me OI sikhte hai'));
    await flush();
    await n.svc.handle(n.msg('z', 'A', 'Good night', 1));
    expect(no.info).toHaveBeenCalledTimes(1);
    expect(n.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: expect.stringContaining('llm (llm): not information') });
    expect(n.mem.infos.size).toBe(0);

    const off = make({ infoLlm: yes.port, env: { SIGNAL_INFO_LLM: 'off' } });
    await off.svc.handle(off.msg('m1', 'A', text));
    expect(off.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'unsure: names an instrument' });
    expect(yes.info).toHaveBeenCalledTimes(1);
  });

  it('re-classification: stored NOISE / VIEW rows become INFO (+ items) or RECAP once; a second run changes nothing', async () => {
    const { port, info } = fakeInfoLlm();
    const m = make({ infoLlm: port });
    const old = (id: string, status: string, text: string, extra: Partial<ClassRow> = {}) => {
      m.mem.texts.set(id, text);
      m.mem.classes.set(id, { messageId: id, channelId: 'A', postedAt: T0, textHash: textHash(text), status: status as never, reason: 'no-action', updatedAt: 0, classVersion: null, ...extra });
    };
    old('o1', 'NOISE', EX.crude);
    old('o2', 'NOISE', EX.oi);
    old('o3', 'LLM_SKIPPED', EX.caption, { parser: 'vision', reason: 'image not read: SIGNAL_VISION=off' });
    old('o4', 'VIEW', EX.usoil, { reason: 'analysis: IF' });
    old('o5', 'VIEW', 'Nifty near resistance, monthly close needed', { reason: 'analysis: RESISTANCE' });
    old('o9', 'VIEW', '', { parser: 'vision', reason: 'vision (llm): image is a view', llmResult: { kind: 'VIEW', imageSha256: 'e'.repeat(64) } });
    old('o6', 'NOISE', EX.recap);
    old('o7', 'NOISE', 'Good morning guys 🙏🏻 Have a great weekend');
    old('o8', 'SIGNAL', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', { signalId: 'sigX', reason: null });

    const first = await m.svc.reclassifyStored();
    expect(first).toEqual({ scanned: 8, info: 6, recap: 1, noise: 0, kept: 1 });
    expect(['o1', 'o2', 'o3', 'o4', 'o5', 'o9'].map((id) => m.mem.classes.get(id)?.status)).toEqual(['INFO', 'INFO', 'INFO', 'INFO', 'INFO', 'INFO']);
    expect(m.mem.classes.get('o3')).toMatchObject({ parser: 'vision' }); // the vision state is kept
    expect(m.mem.classes.get('o5')).toMatchObject({ reason: expect.stringContaining('info') });
    expect(m.mem.classes.get('o9')).toMatchObject({ parser: 'vision', reason: expect.stringContaining('migrated from VIEW'), llmResult: expect.objectContaining({ imageSha256: 'e'.repeat(64) }) });
    expect(m.mem.classes.get('o6')).toMatchObject({ status: 'RECAP' });
    expect(m.mem.classes.get('o7')).toMatchObject({ status: 'NOISE', reason: 'no-action' });
    expect(m.mem.classes.get('o8')).toMatchObject({ status: 'SIGNAL', signalId: 'sigX' }); // never touched
    expect(m.mem.infos.get('o1')?.items).toHaveLength(2);
    expect(m.mem.infos.get('o3')?.items).toEqual([expect.objectContaining({ underlying: 'NIFTY', bias: 'BULL' })]);
    expect(m.mem.infos.get('o4')?.items).toEqual([expect.objectContaining({ underlying: 'NIFTY', bias: 'BEAR', horizon: 'MONTHS' })]);
    expect(info).not.toHaveBeenCalled(); // never an LLM for history
    expect(m.emitted).toEqual([]);

    const snapshot = JSON.stringify([...m.mem.classes.entries()].map(([k, v]) => [k, v.status, v.reason]));
    const second = await m.svc.reclassifyStored();
    expect(second).toEqual({ scanned: 0, info: 0, recap: 0, noise: 0, kept: 0 });
    expect(JSON.stringify([...m.mem.classes.entries()].map(([k, v]) => [k, v.status, v.reason]))).toBe(snapshot);

    const disabled = make({ env: { SIGNAL_INFO_RECLASSIFY: 'off' } });
    expect(await disabled.svc.reclassifyStored()).toEqual({ scanned: 0, info: 0, recap: 0, noise: 0, kept: 0 });
  });
});

describe('SignalIntakeService — supreme fixes W3 (audit 2026-11-27)', () => {
  const IMG = { kind: 'photo' as const, path: '/data/w3.jpg', sha256: 'd'.repeat(64), mimeType: 'image/jpeg', bytes: 50_000 };
  const silverCall = { underlying: 'SILVER', instrumentKind: 'FUT', strike: null, expiry: null, side: 'BUY', entryType: 'ABOVE', entryLow: 40, entryHigh: 40, sl: 37, targets: [44], qty: null, horizon: 'INTRADAY', confidence: 0.8 };
  const DESC = 'Silver chart, 40 to 44 move circled, gains-done stamp';
  const vision = (reply: Partial<VisionReply> = {}, o: { used?: number } = {}) => {
    const classify = jest.fn(async (): Promise<VisionReply> => ({ kind: 'NOISE', isSignal: false, signals: [], description: DESC, ...reply }) as VisionReply);
    return { v: { unavailable: () => null, usedSince: jest.fn(async () => o.used ?? 0), classify } as unknown as SignalVision, classify };
  };
  const img = (m: ReturnType<typeof make>, id: string, ch: string, text = '', atMin = 0) => ({ ...m.msg(id, ch, text, atMin), hasMedia: true, media: IMG });
  const done = (m: ReturnType<typeof make>) => m.emitted.filter(([e]) => e === 'signal.vision.done').map(([, p]) => p as { reading: Record<string, unknown> | null; skipped?: string });
  const drain = async (m: ReturnType<typeof make>) => {
    await flush();
    await m.svc.handle(m.msg('zz', 'Z', 'Good night', 59));
  };

  describe('every image post goes to vision', () => {
    it('a recap caption: RECAP stands, the row gains the image description, vision.done carries it', async () => {
      const { v, classify } = vision({ kind: 'SIGNAL', isSignal: true, signals: [silverCall] as never });
      const m = make({ vision: v });
      await m.svc.handle(img(m, 'm1', 'A', 'Live Analysis of 23th OCT\nBANKNIFTY 52000CE 180 TO 260'));
      await drain(m);
      expect(classify).toHaveBeenCalledTimes(1);
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'RECAP', llmResult: expect.objectContaining({ description: DESC, imageSha256: IMG.sha256 }) });
      expect(m.mem.signals).toHaveLength(0);
      expect(done(m)).toEqual([expect.objectContaining({ reading: expect.objectContaining({ description: DESC }) })]);
    });

    it('an update caption: the UPDATE link stands and gains the description', async () => {
      const { v } = vision();
      const m = make({ vision: v });
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140/160'));
      await m.svc.handle(img(m, 'm2', 'A', 'trail SL to cost', 5));
      await drain(m);
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'UPDATE', updateKind: 'TRAIL_SL', signalId: 'sig1', llmResult: expect.objectContaining({ description: DESC }) });
    });

    it('final review item 3: past 70% of the cap, describe-only reads are skipped; image-as-the-call posts still read; logged once a day', async () => {
      const logs = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const warns = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        // 84 of 120 used (70%).
        const { v, classify } = vision({}, { used: 84 });
        const m = make({ vision: v });
        // A caption that is the call: the image would only be described → skipped, class unchanged.
        await m.svc.handle(img(m, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
        // A recap screenshot (P&L): describe-only too → skipped.
        await m.svc.handle(img(m, 'm2', 'A', 'Live Analysis of 23th OCT\nBANKNIFTY 52000CE 180 TO 260', 1));
        expect(classify).not.toHaveBeenCalled();
        expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'rule' });
        expect(m.mem.classes.get('m2')).toMatchObject({ status: 'RECAP' });
        expect(done(m).map((d) => d.skipped)).toEqual([expect.stringMatching(/^vision reserve: /), expect.stringMatching(/^vision reserve: /)]);
        // An image with no caption call (the image IS the call): read.
        await m.svc.handle(img(m, 'm3', 'A', '', 2));
        await flush();
        expect(classify).toHaveBeenCalledTimes(1);
        const reserveLines = [...logs.mock.calls, ...warns.mock.calls].map((c) => String(c[0])).filter((l) => /vision reserve/.test(l));
        expect(reserveLines).toHaveLength(1);
        // Below 70% a describe-only read runs as before.
        const low = vision({}, { used: 83 });
        const n = make({ vision: low.v });
        await n.svc.handle(img(n, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
        expect(low.classify).toHaveBeenCalledTimes(1);
      } finally {
        logs.mockRestore();
        warns.mockRestore();
      }
    });

    it('a describe-only read that is capped / fails never overwrites the caption class', async () => {
      const capped = make({ vision: vision({}, { used: 120 }).v });
      await capped.svc.handle(img(capped, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      expect(capped.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'rule', signalId: 'sig1' });
      expect(done(capped)).toEqual([expect.objectContaining({ reading: null, skipped: 'daily vision cap 120 reached' })]);

      const classify = jest.fn(async () => {
        throw new Error('claude CLI: timed out');
      });
      const failed = make({ vision: { unavailable: () => null, usedSince: jest.fn(async () => 0), classify } as unknown as SignalVision });
      await failed.svc.handle(img(failed, 'm1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      await drain(failed);
      expect(failed.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', parser: 'rule', signalId: 'sig1' });
      expect(done(failed)).toEqual([expect.objectContaining({ reading: null, skipped: expect.stringContaining('vision failed') })]);
    });

    it('an LLM-parse reply already on the row is kept whole; the image reading rides under `image`', async () => {
      const m = make({ vision: vision().v });
      const prior = { isSignal: true, signals: [] };
      await m.mem.store.saveClass({ messageId: 'm1', channelId: 'A', postedAt: T0, textHash: 'h', status: 'SIGNAL', parser: 'llm', llmResult: prior, signalId: 'sigX' });
      const svc = m.svc as unknown as { applyVision: (...a: unknown[]) => Promise<void> };
      const reply: VisionReply = { kind: 'NOISE', isSignal: false, signals: [], description: DESC } as VisionReply;
      await svc.applyVision(img(m, 'm1', 'A'), T0, IMG, reply, { messageId: 'm1', channelId: 'A', postedAt: T0, textHash: 'h' }, 'llm', true);
      expect(m.mem.classes.get('m1')).toMatchObject({
        status: 'SIGNAL', parser: 'llm', signalId: 'sigX',
        llmResult: { ...prior, image: expect.objectContaining({ description: DESC }), description: DESC, descriptionSource: 'model', imageSha256: IMG.sha256 },
      });
    });

    it('Fix 4: a stand-in copied to the top level of an LLM-parse row carries descriptionSource stand-in there too', async () => {
      const m = make({ vision: vision().v });
      await m.mem.store.saveClass({ messageId: 'm1', channelId: 'A', postedAt: T0, textHash: 'h', status: 'SIGNAL', parser: 'llm', llmResult: { isSignal: true, signals: [] }, signalId: 'sigX' });
      const svc = m.svc as unknown as { applyVision: (...a: unknown[]) => Promise<void> };
      const reply = { kind: 'NOISE', isSignal: false, signals: [], description: 'image; the model gave no description', descriptionSource: 'stand-in' } as VisionReply;
      await svc.applyVision(img(m, 'm1', 'A'), T0, IMG, reply, { messageId: 'm1', channelId: 'A', postedAt: T0, textHash: 'h' }, 'llm', true);
      expect(m.mem.classes.get('m1')?.llmResult).toMatchObject({
        description: 'image; the model gave no description', descriptionSource: 'stand-in', image: expect.objectContaining({ descriptionSource: 'stand-in' }),
      });
    });

    it('an image post R could not download (no caption) is NOISE with the reason, not "empty"', async () => {
      const m = make({ vision: vision().v });
      await m.svc.handle({ ...m.msg('m1', 'A', ''), hasMedia: true });
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'NOISE', reason: 'empty caption; image not downloaded' });
    });
  });

  describe('result posts are RECAP, never a new signal', () => {
    it('Mr. P "Silver 40 to 44++ … gains done" (text and image) → RECAP, no signal, even when vision says SIGNAL', async () => {
      const { v } = vision({ kind: 'SIGNAL', isSignal: true, signals: [silverCall] as never });
      const m = make({ vision: v });
      await m.svc.handle(m.msg('m1', 'A', 'Silver 40 to 44++ … gains done'));
      await m.svc.handle(img(m, 'm2', 'A', 'Silver buy 40 to 44++ … gains done 🔥', 1));
      await drain(m);
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'RECAP', reason: expect.stringMatching(/^result:/) });
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'RECAP', llmResult: expect.objectContaining({ description: DESC }) });
      expect(m.mem.signals).toHaveLength(0);
      expect(m.emitted.filter(([e]) => e === 'signal.ready')).toEqual([]);
    });

    it('a result AND a new call with entry + stop (or entry + target) stays a SIGNAL for the new call (ruling 2026-11-28)', async () => {
      // Two instruments in one post: the rule parser passes it to the LLM parse (never RECAP), which reads the new call.
      const niftyCall = { underlying: 'NIFTY', instrumentKind: 'CE', strike: 24000, expiry: null, side: 'BUY', entryType: 'ABOVE', entryLow: 120, entryHigh: 120, sl: 100, targets: [], qty: null, horizon: 'INTRADAY', confidence: 0.8 };
      const bnCall = { ...niftyCall, underlying: 'BANKNIFTY', instrumentKind: 'PE', strike: 52000, entryLow: 300, entryHigh: 300, sl: null, targets: [350] };
      const llm = jest.fn(async (text: string): Promise<LlmParseReply> => ({ isSignal: true, signals: [text.includes('BANKNIFTY') ? bnCall : niftyCall] as never }));
      const m = make({ llm: llm as jest.Mock });
      await m.svc.handle(m.msg('m1', 'A', 'Silver 40 to 44++ gains done ✅ Now BUY NIFTY 24000 CE ABOVE 120 SL 100'));
      await flush();
      await m.svc.handle(m.msg('m2', 'B', 'Crude 120 to 160 done. BUY BANKNIFTY 52000 PE ABOVE 300 TGT 350', 1));
      await flush();
      await m.svc.handle(m.msg('z', 'Z', 'Good night', 2));
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL' });
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'SIGNAL' });
      expect(m.mem.signals.map((s) => [s.underlying, s.strike])).toEqual([['NIFTY', 24000], ['BANKNIFTY', 52000]]);
    });

    it('a REPOSTED call with its outcome is RECAP — the old call own SL / TGT is not a new call (review 2026-11-28)', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140 🎯 done'));
      await m.svc.handle(m.msg('m2', 'B', 'target 1 done, now buy NIFTY 24000 CE above 120', 1)); // no stop / target after the outcome
      await m.svc.handle(m.msg('m3', 'C', 'T1 done ✅ BUY BANKNIFTY 52000 PE ABOVE 300 SL 250', 2));
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'RECAP' });
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'RECAP' });
      expect(m.mem.classes.get('m3')).toMatchObject({ status: 'SIGNAL' });
      expect(m.mem.signals.map((s) => [s.underlying, s.strike, s.sl])).toEqual([['BANKNIFTY', 52000, 250]]);
    });

    it('final review item 9: a repost of one of the SAME channel\'s calls from the current session, with an outcome phrase, is RECAP, not a new signal', async () => {
      // Controller ruling: outcome phrase AND a match from the CURRENT session ⇒ RECAP.
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      expect(m.mem.signals).toHaveLength(1);
      // Same session, 2 h later (outside the 30-min cluster window, so not the DUPLICATE path): outcome-first repost.
      m.setNow(new Date(T0.getTime() + 121 * 60_000));
      await m.svc.handle(m.msg('m2', 'A', 'TARGET ACHIEVED 🎯 BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', 120));
      expect(m.mem.signals).toHaveLength(1);
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'RECAP', reason: expect.stringMatching(/^result: .*repost of this channel's call sig1/) });
      // A genuinely new strike is a new signal.
      await m.svc.handle(m.msg('m3', 'A', 'TARGET ACHIEVED 🎯 BUY NIFTY 24100 CE ABOVE 120 SL 100 TGT 140', 120));
      expect(m.mem.classes.get('m3')).toMatchObject({ status: 'SIGNAL' });
      // The same call with its outcome in ANOTHER channel is its own signal.
      await m.svc.handle(m.msg('m4', 'B', 'TARGET ACHIEVED 🎯 BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', 120));
      expect(m.mem.classes.get('m4')).toMatchObject({ status: 'SIGNAL' });
      expect(m.mem.signals.map((s) => [s.channelId, s.strike])).toEqual([['A', 24000], ['A', 24100], ['B', 24000]]);
    });

    it('final review item 9 (narrowed): the same call re-issued NEXT session, with or without an outcome, stays a SIGNAL', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      // Fri → Mon: a deliberate re-issue.
      const MON = 3 * 24 * 60;
      m.setNow(new Date(T0.getTime() + (MON + 1) * 60_000));
      await m.svc.handle(m.msg('m2', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', MON));
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'SIGNAL' });
      // A match only from an earlier session does not make an outcome post RECAP either (m2 is today's now, so use
      // a fresh channel with Friday's call only).
      const n = make();
      await n.svc.handle(n.msg('f1', 'C', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      n.setNow(new Date(T0.getTime() + (MON + 1) * 60_000));
      await n.svc.handle(n.msg('f2', 'C', 'TARGET ACHIEVED 🎯 BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', MON));
      expect(n.mem.classes.get('f2')).toMatchObject({ status: 'SIGNAL' });
    });

    it('final review item 9 (narrowed): a same-session repeat WITHOUT an outcome keeps the existing dedup behaviour', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      // Inside the cluster window: DUPLICATE (unchanged).
      await m.svc.handle(m.msg('m2', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', 5));
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'DUPLICATE', signalId: 'sig1' });
      // Outside the window, no outcome: a SIGNAL as before (never RECAP).
      m.setNow(new Date(T0.getTime() + 121 * 60_000));
      await m.svc.handle(m.msg('m3', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', 120));
      expect(m.mem.classes.get('m3')).toMatchObject({ status: 'SIGNAL' });
    });

    it('a pure result post that the rule parser could read as a bare entry is RECAP', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'Silver buy 40 to 44++ gains done'));
      expect(m.mem.signals).toHaveLength(0);
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'RECAP' });
    });

    it('"target hit" for a call of the channel stays its UPDATE; with no call to link it is RECAP (not an orphan)', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140/160'));
      await m.svc.handle(m.msg('m2', 'A', 'Target 1 hit', 10));
      await m.svc.handle(m.msg('m3', 'C', 'Target 1 hit', 11));
      expect(m.mem.classes.get('m2')).toMatchObject({ status: 'UPDATE', updateKind: 'TARGET_HIT', signalId: 'sig1' });
      expect(m.mem.classes.get('m3')).toMatchObject({ status: 'RECAP', reason: expect.stringMatching(/^result:/) });
    });
  });

  describe('strike sanity', () => {
    const setRefs = (m: ReturnType<typeof make>, rows: Array<[string, number]>) => {
      m.mem.refs.clear();
      for (const [k, s] of rows) m.mem.refs.set(k, s);
    };

    it('"SENSEX 25850 PE" with NIFTY the only index within 15% → a NIFTY call, reMatched recorded', async () => {
      const m = make();
      setRefs(m, [['NIFTY', 26_000], ['SENSEX', 85_000], ['BANKNIFTY', 59_000]]);
      await m.svc.handle(m.msg('m1', 'A', 'BUY SENSEX 25850 PE ABOVE 120 SL 100 TGT 140'));
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'NIFTY', strike: 25_850, tags: expect.arrayContaining(['REMATCHED_FROM:SENSEX']) });
      expect(m.mem.classes.get('m1')).toMatchObject({ status: 'SIGNAL', reason: expect.stringContaining('reMatched') });
    });

    /** The REAL 2026-11-27 closes (controller, candles_1d). BANKEX has no data. */
    const NOV27: Array<[string, number]> = [['NIFTY', 25_607.2], ['BANKNIFTY', 63_040.9], ['FINNIFTY', 28_337.15], ['SENSEX', 83_339.26]];

    it('prod 2026-11-27 SHRI RAM "SENSEX 25850 PE": NIFTY and FINNIFTY fit → NIFTY (closest); reMatched {from, to, candidates}', async () => {
      const m = make();
      setRefs(m, NOV27);
      await m.svc.handle(m.msg('m1', 'A', 'BUY SENSEX 25850 PE ABOVE 120 SL 100 TGT 140'));
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'NIFTY', strike: 25_850, tags: expect.arrayContaining(['REMATCHED_FROM:SENSEX']) });
      const reason = String(m.mem.classes.get('m1')?.reason);
      expect(JSON.parse(reason.replace(/^reMatched /, ''))).toEqual({ from: 'SENSEX', to: 'NIFTY', candidates: ['NIFTY', 'FINNIFTY'] });
      // Machine-readable too: llm_result.reMatched.
      expect(m.mem.classes.get('m1')?.llmResult).toEqual({ reMatched: { from: 'SENSEX', to: 'NIFTY', candidates: ['NIFTY', 'FINNIFTY'] } });
    });

    it('prod 2026-12-03 "SENSEX 832000 PE": an extra zero → the listed 83200 PE', async () => {
      const master = [{ exch_seg: 'BFO', name: 'SENSEX', instrumenttype: 'OPTIDX', symbol: 'SENSEX26OCT83200PE', expiry: '29OCT2026', strike: '8320000.000000', token: '888' }];
      const m = make({ master });
      setRefs(m, NOV27);
      await m.svc.handle(m.msg('m1', 'A', 'SENSEX 832000 PE ABOVE 157'));
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'SENSEX', strike: 83_200, token: '888' });
    });

    it('prod 2026-11-27 Stock Gainers "SENSEX 62500 PE" → BANKNIFTY (0.9% from 63 040.9)', async () => {
      const m = make();
      setRefs(m, NOV27);
      await m.svc.handle(m.msg('m1', 'A', 'BUY SENSEX 62500 PE ABOVE 300 SL 250 TGT 400'));
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'BANKNIFTY', strike: 62_500 });
      expect(m.mem.classes.get('m1')?.reason).toBe('reMatched {"from":"SENSEX","to":"BANKNIFTY","candidates":["BANKNIFTY"]}');
    });

    it('an edit of a re-matched call keeps the re-matched contract (review 2026-11-28)', async () => {
      const master = [{ exch_seg: 'NFO', name: 'NIFTY', instrumenttype: 'OPTIDX', symbol: 'NIFTY27OCT2625850PE', expiry: '27OCT2026', strike: '2585000.000000', token: '777' }];
      const m = make({ master });
      setRefs(m, NOV27);
      await m.svc.handle(m.msg('m1', 'A', 'BUY SENSEX 25850 PE ABOVE 120 SL 100 TGT 140'));
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'NIFTY', token: '777' });
      await m.svc.handle({ ...m.msg('m1', 'A', 'BUY SENSEX 25850 PE ABOVE 125 SL 100 TGT 140'), edited: true });
      expect(m.mem.signals).toHaveLength(1);
      expect(m.mem.signals[0]).toMatchObject({ underlying: 'NIFTY', entryLow: 125, token: '777', tradingsymbol: 'NIFTY27OCT2625850PE', exchange: 'NFO' });
    });

    it('a strike near its index is untouched; no reference close → no check', async () => {
      const m = make();
      await m.svc.handle(m.msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
      m.mem.refs.clear();
      await m.svc.handle(m.msg('m2', 'B', 'BUY SENSEX 25850 PE ABOVE 120 SL 100 TGT 140', 1));
      expect(m.mem.signals.map((s) => s.underlying)).toEqual(['NIFTY', 'SENSEX']);
    });
  });
});

describe('named expiry (audit 2026-11-28, Mr P "December 29" traded on the weekly)', () => {
  const row = (d: string, mon: string, token: string) => ({
    exch_seg: 'NFO', name: 'NIFTY', instrumenttype: 'OPTIDX', symbol: `NIFTY${d}${mon}2624000CE`, expiry: `${d}${mon}2026`, strike: '2400000.000000', token,
  });
  // The real NIFTY calendar: Tuesday weeklies; the Nov monthly is Mon 23-Nov (Guru Nanak Jayanti on Tue 24-Nov).
  const master = [row('27', 'OCT', '111'), row('03', 'NOV', '222'), row('23', 'NOV', '333')];
  const llmCall = { underlying: 'NIFTY', instrumentKind: 'CE', strike: 24000, expiry: null, side: 'BUY', entryType: 'ABOVE', entryLow: 120, entryHigh: 120, sl: 100, targets: [150], qty: null, horizon: 'BTST', confidence: 0.8 };

  it('an LLM parse with no expiry takes the expiry the post names', async () => {
    const llm = jest.fn(async (): Promise<LlmParseReply> => ({ isSignal: true, signals: [llmCall as never] }));
    const { svc, mem, msg } = make({ llm, master });
    await svc.handle(msg('m1', 'A', 'Btst (November 23) NIFTY 24000 CE 120 ke upar lelo, 100 ka stop, 150 tak jayega'));
    await flush();
    await svc.handle(msg('x', 'A', 'BUY NIFTY 24100 CE ABOVE 120 SL 100 TGT 140', 1));
    expect(llm).toHaveBeenCalledTimes(1);
    expect(mem.signals[0]).toMatchObject({ parser: 'llm', expiry: '2026-11-23', expirySource: 'message', token: '333', tradingsymbol: 'NIFTY23NOV2624000CE' });
  });

  it('a multi-underlying LLM reply: the expiry written next to CRUDEOIL is not given to the NIFTY call', async () => {
    const llm = jest.fn(async (): Promise<LlmParseReply> => ({ isSignal: true, signals: [llmCall as never] }));
    const { svc, mem, msg } = make({ llm, master });
    await svc.handle(msg('m1', 'A', 'CRUDEOIL 7500 PE 16 DEC EX 285 ke upar\nNIFTY 24000 CE 120 ke upar lelo, 100 ka stop, 150 tak jayega'));
    await flush();
    await svc.handle(msg('x', 'A', 'BUY NIFTY 24100 CE ABOVE 120 SL 100 TGT 140', 1));
    expect(mem.signals[0]).toMatchObject({ parser: 'llm', underlying: 'NIFTY', expiry: '2026-10-27', expirySource: 'master', token: '111' });
  });

  it('a named expiry that is not listed stays unresolved (no token) and records why — never the nearest weekly', async () => {
    const { svc, mem, msg } = make({ master });
    // Fri 27-Nov: not the NIFTY expiry weekday, nothing listed on it — no holiday shift either.
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE 27 Nov ABOVE 120 SL 100 TGT 140'));
    expect(mem.signals[0]).toMatchObject({ expiry: '2026-11-27', expirySource: 'message', token: null, tradingsymbol: null });
    expect(mem.signals[0].tags).toContain('EXPIRY_UNLISTED');
    expect(mem.classes.get('m1')?.reason).toMatch(/named expiry 2026-11-27 is not listed/);
  });

  it('"24 Nov" (the nominal Tuesday) → the holiday-shifted Monday 23-Nov, recorded as expiryShifted', async () => {
    const { svc, mem, msg } = make({ master });
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE 24 Nov ABOVE 120 SL 100 TGT 140'));
    expect(mem.signals[0]).toMatchObject({ expiry: '2026-11-23', expirySource: 'message', token: '333', tradingsymbol: 'NIFTY23NOV2624000CE' });
    expect(mem.signals[0].tags).toContain('EXPIRY_SHIFTED');
    expect(mem.classes.get('m1')?.reason).toBe('expiryShifted {"named":"2026-11-24","listed":"2026-11-23"}');
  });

  it('no expiry named → nearest listed, unchanged', async () => {
    const { svc, mem, msg } = make({ master });
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140'));
    expect(mem.signals[0]).toMatchObject({ expiry: '2026-10-27', expirySource: 'master', token: '111' });
    expect(mem.signals[0].tags).not.toContain('EXPIRY_UNLISTED');
  });

  it('an expiry-correcting repost is a new signal, not a DUPLICATE (MCX COMMODITY 2026-11-18, real pair)', async () => {
    // The Nov crude option expired 17-Nov: "EXPIRY - NOVEMBER" is unresolved; the channel corrects it 33 s later.
    const crude = [
      { exch_seg: 'MCX', name: 'CRUDEOIL', instrumenttype: 'OPTFUT', symbol: 'CRUDEOIL16DEC267500PE', expiry: '16DEC2026', strike: '750000.000000', token: '901' },
      { exch_seg: 'MCX', name: 'CRUDEOIL', instrumenttype: 'OPTFUT', symbol: 'CRUDEOIL15JAN277500PE', expiry: '15JAN2027', strike: '750000.000000', token: '902' },
    ];
    const post = (exp: string) =>
      `▶️COMMODITY MCX TRADE\n\n\n\n🆕 BUY  CRUDEOIL 7500 PE\n\n\n\n📈NEAR LEVEL -  285\n\n\n\n\n📌TARGET  - 310 /330/380\n\n\n\n🚫STOPLOSS -  PAID\n\n\n\n📣EXPIRY -  ${exp}`;
    const { svc, mem } = make({ master: crude, now: new Date('2026-11-18T05:56:00Z') });
    const at = (iso: string, id: string, text: string) => ({ messageId: id, channelId: 'MCXC', text, postedAt: new Date(iso), hasMedia: false });
    await svc.handle(at('2026-11-18T05:54:43Z', 'm1', post('NOVEMBER')));
    await svc.handle(at('2026-11-18T05:55:16Z', 'm2', post('DECEMBER')));
    expect(mem.classes.get('m2')?.status).toBe('SIGNAL');
    expect(mem.signals).toHaveLength(2);
    expect(mem.signals[0]).toMatchObject({ underlying: 'CRUDEOIL', token: null });
    expect(mem.signals[0].tags).toContain('EXPIRY_UNLISTED');
    expect(mem.signals[1]).toMatchObject({ underlying: 'CRUDEOIL', expiry: '2026-12-16', token: '901', tradingsymbol: 'CRUDEOIL16DEC267500PE' });
    // The same post again (same expiry) is still a DUPLICATE.
    await svc.handle(at('2026-11-18T05:55:40Z', 'm3', post('DECEMBER')));
    expect(mem.classes.get('m3')?.status).toBe('DUPLICATE');
  });

  it('a bare repost of a named call stays a DUPLICATE; two different named expiries are two signals', async () => {
    const { svc, mem, msg } = make({ master });
    await svc.handle(msg('m1', 'A', 'BUY NIFTY 24000 CE 03 Nov ABOVE 120 SL 100 TGT 140'));
    await svc.handle(msg('m2', 'A', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', 1));
    expect(mem.classes.get('m2')).toMatchObject({ status: 'DUPLICATE', signalId: 'sig1' });
    await svc.handle(msg('m3', 'A', 'BUY NIFTY 24000 CE 23 Nov ABOVE 120 SL 100 TGT 140', 2));
    expect(mem.classes.get('m3')?.status).toBe('SIGNAL');
    expect(mem.signals.map((s) => s.expiry)).toEqual(['2026-11-03', '2026-11-23']);
    // A named repost of a bare call is still the same idea.
    await svc.handle(msg('m4', 'B', 'BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140', 3));
    await svc.handle(msg('m5', 'B', 'BUY NIFTY 24000 CE 03 Nov ABOVE 120 SL 100 TGT 140', 4));
    expect(mem.classes.get('m5')?.status).toBe('DUPLICATE');
  });

  it('the real 11-23 COPPER calls at 20:27 IST with no expiry stay on 23-Dec (the MCX close applies only to a named expiry)', async () => {
    const copper = ['23NOV2026', '23DEC2026'].map((e, i) => ({
      exch_seg: 'MCX', name: 'COPPER', instrumenttype: 'OPTFUT', symbol: `COPPER${e.slice(0, 5)}${e.slice(7)}1170CE`, expiry: e, strike: '117000.000000', token: `c${i}`,
    }));
    const call = { underlying: 'COPPER', instrumentKind: 'CE', strike: 1170, expiry: null, side: 'BUY', entryType: 'AT', entryLow: 11, entryHigh: 11, sl: null, targets: [], qty: null, horizon: 'INTRADAY', confidence: 0.8 };
    const llm = jest.fn(async (): Promise<LlmParseReply> => ({ isSignal: true, signals: [call as never] }));
    const { svc, mem } = make({ llm, master: copper, now: new Date('2026-11-23T14:58:00Z') });
    await svc.handle({ messageId: 'm1', channelId: 'C', text: 'Copper 1170 ce 11 wala lelo, jaldi', postedAt: new Date('2026-11-23T14:57:56Z'), hasMedia: false });
    await flush();
    await svc.handle({ messageId: 'x', channelId: 'C', text: 'BUY NIFTY 24100 CE ABOVE 120 SL 100 TGT 140', postedAt: new Date('2026-11-23T14:58:30Z'), hasMedia: false });
    expect(mem.signals[0]).toMatchObject({ underlying: 'COPPER', expiry: '2026-12-23', expirySource: 'master', token: 'c1', tradingsymbol: 'COPPER23DEC261170CE' });
  });
});
