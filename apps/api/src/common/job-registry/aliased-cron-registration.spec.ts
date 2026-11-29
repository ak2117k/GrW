import { Injectable, type Type } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Cron, ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import { MarketCuesService } from '../../modules/market-cues/market-cues.service';
import { EventsService } from '../../modules/news-events/events/events.service';
import { OptionsChainService } from '../../modules/options-chain/services/options-chain.service';
import { SentinelRunnerService } from '../../modules/trade-sentinel/services/sentinel-runner.service';

/*
 * @nestjs/schedule 5.0.1 registers an UNNAMED @Cron once per provider wrapper that holds the instance — and a
 * `{ provide: TOKEN, useExisting: Class }` alias is a second wrapper around the SAME instance. Unnamed jobs are
 * keyed by randomUUID (scheduler.orchestrator.js addCron), so the job fires once per alias. A named job is keyed
 * by its name, so the alias overwrites the same entry and it fires once.
 *
 * Prod proof (2026-11-29 job_runs): `EventsService.every2h@market-events` and `...@trade-sentinel` 80 ms apart;
 * `SentinelRunnerService.tick@trade-sentinel` and `#2` on every 30 s tick.
 */

const ALIAS_A = Symbol('ALIAS_A');
const ALIAS_B = Symbol('ALIAS_B');

/** The bare instance: the real prototype (decorators), no constructor deps, no lifecycle hooks. */
function bare<T>(cls: Type<T>): T {
  const o = Object.create(cls.prototype) as Record<string, unknown>;
  for (const hook of ['onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown']) {
    o[hook] = undefined;
  }
  return o as T;
}

/** Every @Cron method on the class, with the decorator's options. */
function cronMethods(cls: Type<unknown>): Array<{ method: string; name?: string }> {
  return Object.getOwnPropertyNames(cls.prototype)
    .map((method) => {
      const fn: unknown = Object.getOwnPropertyDescriptor(cls.prototype, method)?.value; // value only: never run a getter
      const opts = typeof fn === 'function' ? (Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, fn) as { name?: string } | undefined) : undefined;
      return opts ? { method, name: opts.name } : null;
    })
    .filter((x): x is { method: string; name?: string } => x !== null);
}

async function cronCount(cls: Type<unknown>, aliases: symbol[]): Promise<{ count: number; names: string[] }> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [ScheduleModule.forRoot()],
    providers: [{ provide: cls, useValue: bare(cls) }, ...aliases.map((a) => ({ provide: a, useExisting: cls }))],
  }).compile();
  await moduleRef.init();
  try {
    const names = [...moduleRef.get(SchedulerRegistry).getCronJobs().keys()];
    return { count: names.length, names };
  } finally {
    await moduleRef.close();
  }
}

@Injectable()
class UnnamedProbe {
  @Cron('0 0 3 * * *')
  sweep(): void {}
}

describe('@Cron on a class with useExisting aliases', () => {
  it('the scheduler double-registers an UNNAMED cron per alias (the bug this guards against)', async () => {
    expect((await cronCount(UnnamedProbe, [ALIAS_A])).count).toBe(2);
  });

  const ALIASED: Array<[string, Type<unknown>, string[]]> = [
    // class, the aliases it has in the app (MACRO_CUES / MARKET_EVENTS / SETUP_CHAIN_SOURCE / TRACKER_WAKE)
    ['MarketCuesService', MarketCuesService, ['MACRO_CUES']],
    ['EventsService', EventsService, ['MARKET_EVENTS']],
    ['OptionsChainService', OptionsChainService, ['SETUP_CHAIN_SOURCE']],
    ['SentinelRunnerService', SentinelRunnerService, ['TRACKER_WAKE']],
  ];

  describe.each(ALIASED)('%s', (label, cls) => {
    const methods = cronMethods(cls);

    it('every @Cron carries an explicit name of the form Class.method (stable job_runs name)', () => {
      expect(methods.length).toBeGreaterThan(0);
      for (const m of methods) expect(m.name).toBe(`${label}.${m.method}`);
    });

    it('registers each job exactly once with two useExisting aliases', async () => {
      const { count, names } = await cronCount(cls, [ALIAS_A, ALIAS_B]);
      expect(count).toBe(methods.length);
      expect(names.sort()).toEqual(methods.map((m) => `${label}.${m.method}`).sort());
    });
  });
});
