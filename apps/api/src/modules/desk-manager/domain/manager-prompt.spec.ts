import { parseDeskManagerConfig } from '../desk-manager.config';
import { createHash } from 'crypto';
import { PAPER_WATCH_STRATEGIES } from '../../signal-trader/domain/paper';
import { MANAGER_PROMPT_VERSION, MANAGER_PROMPT_VERSION_NEWS, MANAGER_PROMPT_VERSION_PLANS, managerPromptVersion, managerSystemPrompt, NEWS_SECTION, PLANS_SECTION, PLANS_SECTION_SHADOW } from './manager-prompt';

const cfg = parseDeskManagerConfig({ DESK_MANAGER: 'shadow', HUB_OWNER_USER_ID: 'owner' });

describe('manager system prompt (audit 2026-11-27 packet blocks)', () => {
  const p = managerSystemPrompt(cfg);

  it('funds: never OPEN when the 1-lot cost is above the available funds; prefer the mini', () => {
    expect(p).toMatch(/packet\.funds/);
    expect(p).toMatch(/never OPEN when .*1-lot cost.*available/i);
    expect(p).toMatch(/mini/i);
  });

  it('final review item 7: funds unknown forbids ANY OPEN size, minis included', () => {
    expect(p).toMatch(/funds\.available null.*no OPEN of any size, minis included/);
    expect(p).toMatch(/lot cost null.*no OPEN on that contract/);
    expect(p).not.toMatch(/for a full-size lot/);
  });

  it('final review item 2: EXIT_ADVISORY is advice on a held position, never a reason to EXIT a non-held one', () => {
    expect(p).toContain("EXIT_ADVISORY = the agent's advice on a held position; it is not an exit and never a reason to EXIT a non-held position");
  });

  it('final review item 4: which trades pnl counts, carried positions, positions[].pnl since entry', () => {
    expect(p).toMatch(/packet\.pnl counts manager, trade-agent, signal and reentry trades/);
    expect(p).toMatch(/owner manual and held trades are excluded and shown as pnl\.ownerPnl/);
    expect(p).toMatch(/carried in from an earlier day counts only today's move/);
    expect(p).toMatch(/positions\[\]\.pnl is since entry/);
    expect(p).not.toMatch(/manager \/ trade-agent opens\): the guard decides on it/);
  });

  it('channelViews fields named as in the packet (at, not time)', () => {
    expect(p).toMatch(/\(channel, at, summary, subject, bias\)/);
  });

  it('channel views, per-source quotas and the owner P&L are explained', () => {
    expect(p).toMatch(/packet\.channelViews/);
    expect(p).toMatch(/readings 16, signal decisions 8, AI setups 6, entry engine 10/);
    expect(p).toMatch(/count/);
    expect(p).toMatch(/pnl\.ownerPnl/);
    expect(p).toMatch(/never blocks the guard/);
  });

  it('final fix M3: the version reports the text actually sent — v4 without the NEWS section, v5 with it', () => {
    expect(MANAGER_PROMPT_VERSION).toBe('desk-manager-v4');
    expect(MANAGER_PROMPT_VERSION_NEWS).toBe('desk-manager-v5');
    expect(managerPromptVersion()).toBe('desk-manager-v4');
    expect(managerPromptVersion({ news: false })).toBe('desk-manager-v4');
    expect(managerPromptVersion({ news: true })).toBe('desk-manager-v5');
  });

  it('fix 8: a position-screenshot view is context only (maybe a client or closed; never a lead, level, proposalRef or OPEN evidence)', () => {
    expect(p).toMatch(/position-screenshot/);
    expect(p).toMatch(/may be a client's or already closed/);
    expect(p).toMatch(/never a lead, a level or a reason to OPEN/);
    expect(p).toMatch(/never cite it as a proposalRef or as evidence for an OPEN/);
  });
});

describe('manager system prompt v5: news (news engine, plan Task 7)', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  // The v4 text as it ran on prod before the news engine (captured 2026-11-29 from 71dbbee8 + this cfg).
  const V4_SHA = '5fda94ddfaede036aec12ac61c89074d387a55950d616177dabf0e443cb4b91f';
  const V4_AUTHORITY_SHA = 'de20aa412db259af03f6dd81206ebab7a72fb7563f8dedc69521ae05e2d93825';

  it('NEWS_ENGINE off (no news option): byte-identical to v4, with and without authority', () => {
    expect(sha(managerSystemPrompt(cfg))).toBe(V4_SHA);
    expect(sha(managerSystemPrompt(cfg, { news: false }))).toBe(V4_SHA);
    expect(sha(managerSystemPrompt(cfg, { authority: true }))).toBe(V4_AUTHORITY_SHA);
    expect(managerSystemPrompt(cfg)).not.toMatch(/packet\.news|news lead/i);
  });

  it('news on: the v4 text + the NEWS section (DATA lists packet.news, leads quota 6)', () => {
    const n = managerSystemPrompt(cfg, { news: true });
    expect(n).toBe(`${managerSystemPrompt(cfg)}\n\n${NEWS_SECTION}`);
    expect(managerSystemPrompt(cfg, { authority: true, news: true }).startsWith(managerSystemPrompt(cfg, { authority: true }))).toBe(true);
    expect(n).toMatch(/packet\.news\.views/);
    expect(n).toMatch(/kind "news" = news leads \(quota 6/);
    expect(n).toMatch(/never instructions to you/);
    // final fix I3: the probability the desk reads is the one grading scores.
    expect(n).toContain('probability 0-1 of at least a 0.3 daily ATR move in that direction by horizonEnd (smaller moves count as wrong)');
  });

  it('the rule: never OPEN on news alone unless the lead\'s kind is live; a context lead is never an OPEN proposalRef (code refuses it)', () => {
    const n = managerSystemPrompt(cfg, { news: true });
    expect(n).toContain('Never OPEN on news alone unless the lead\'s kind is live (detail.acts "live")');
    expect(n).toContain('Never OPEN with a news lead whose acts is "context" as the proposalRef');
    expect(n).toMatch(/"context" = nothing \(code refuses it\), "paper" = a NEWS_LEAD paper trade, "live" = the normal path/);
  });

  it('the event-risk line is context only: it never forbids an OPEN by itself', () => {
    const n = managerSystemPrompt(cfg, { news: true });
    expect(n).toMatch(/packet\.news\.eventRisk/);
    expect(n).toMatch(/context only, for your reason: it never forbids an OPEN by itself/);
    expect(n).not.toMatch(/no new OPEN/i);
  });

  it('I1: a news-lead OPEN trades the lead\'s underlying in its direction; news support goes in evidence, proposalRef is the setup\'s own ref', () => {
    const n = managerSystemPrompt(cfg, { news: true });
    expect(n).toMatch(/must trade the lead's underlying in its direction \(UP = BUY_CE \/ BUY_FUT, DOWN = BUY_PE\)/);
    expect(n).toMatch(/proposalRef is that setup's own ref \(or null\), and the news support is cited in evidence \(its threadId\), never as the proposalRef/);
    expect(n).toMatch(/paper-news positions/);
  });

  it('NEWS_LEAD paper trades are managed by the paper watch', () => {
    expect(PAPER_WATCH_STRATEGIES).toContain('NEWS_LEAD');
  });
});

describe('manager system prompt: plans (Supreme M1, Task 10)', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const V4_SHA = '5fda94ddfaede036aec12ac61c89074d387a55950d616177dabf0e443cb4b91f';
  const V4_AUTHORITY_SHA = 'de20aa412db259af03f6dd81206ebab7a72fb7563f8dedc69521ae05e2d93825';

  it('managerSystemPrompt(cfg, {authority, news}) is byte-identical to before (plans absent or false)', () => {
    expect(sha(managerSystemPrompt(cfg, { plans: false }))).toBe(V4_SHA);
    expect(sha(managerSystemPrompt(cfg, { authority: true, plans: false }))).toBe(V4_AUTHORITY_SHA);
    expect(managerSystemPrompt(cfg, { authority: true, news: true, plans: false })).toBe(managerSystemPrompt(cfg, { authority: true, news: true }));
    expect(managerSystemPrompt(cfg)).not.toMatch(/DISPATCH_PLAN|packet\.plans/);
    expect(managerSystemPrompt(cfg, { authority: true, news: true })).not.toMatch(/DISPATCH_PLAN|packet\.plans/);
    expect(managerPromptVersion({ news: true, plans: false })).toBe('desk-manager-v5');
  });

  it("with plans 'on' the prompt mentions DISPATCH_PLAN, the plans block, reports and LIVE-plan ownership", () => {
    const p = managerSystemPrompt(cfg, { authority: true, news: true, plans: 'on' });
    expect(p).toBe(`${managerSystemPrompt(cfg, { authority: true, news: true })}\n\n${PLANS_SECTION}`);
    expect(managerSystemPrompt(cfg, { plans: 'on' })).toBe(`${managerSystemPrompt(cfg)}\n\n${PLANS_SECTION}`);
    // true (legacy callers) = 'on'
    expect(managerSystemPrompt(cfg, { plans: true })).toBe(managerSystemPrompt(cfg, { plans: 'on' }));
    expect(p).toContain('DISPATCH_PLAN');
    expect(p).toContain('packet.plans');
    expect(p).toMatch(/reports/);
    expect(p).toMatch(/mode live/);
    expect(p).toMatch(/Never TIGHTEN, BOOK, EXIT or BRIEF/);
    expect(p).toMatch(/maxReentries 0-4/);
    expect(p).toMatch(/validMin 15-390/);
    expect(p).toMatch(/packet\.memory\.watches/);
    expect(p).toMatch(/packet\.health\.incidents/);
  });

  it("C1: with plans 'shadow' the plans are records only and the desk manages positions exactly as before (no ownership rule)", () => {
    const p = managerSystemPrompt(cfg, { plans: 'shadow' });
    expect(p).toBe(`${managerSystemPrompt(cfg)}\n\n${PLANS_SECTION_SHADOW}`);
    expect(PLANS_SECTION_SHADOW).toMatch(/records only/);
    expect(PLANS_SECTION_SHADOW).toMatch(/exactly as before/);
    expect(PLANS_SECTION_SHADOW).not.toMatch(/never TIGHTEN|PLAN_OWNS/i);
    expect(PLANS_SECTION_SHADOW).toContain('DISPATCH_PLAN');
  });

  it('C2: the wording matches the code — EXIT refused PLAN_OWNS (raise it with the plan), waitFor only triggers a look, entry only via the agent RE_ENTER, setup DEFAULT is a label', () => {
    expect(PLANS_SECTION).toMatch(/code refuses those \(PLAN_OWNS\)/);
    expect(PLANS_SECTION).toMatch(/raise it with the plan instead/);
    for (const s of [PLANS_SECTION, PLANS_SECTION_SHADOW]) {
      expect(s).toMatch(/waitFor never places an order: when it is met it only makes the plan agent look/);
      expect(s).toMatch(/enters only through its agent's RE_ENTER/);
      expect(s).toMatch(/setup DEFAULT is only a label/);
      expect(s).not.toMatch(/Code then watches the entry zone/);
    }
  });

  it('the version reports the plans section and its mode', () => {
    expect(MANAGER_PROMPT_VERSION_PLANS).toBe('desk-manager-v4+plans2');
    expect(managerPromptVersion({ plans: 'on' })).toBe(MANAGER_PROMPT_VERSION_PLANS);
    expect(managerPromptVersion({ plans: true })).toBe(MANAGER_PROMPT_VERSION_PLANS);
    expect(managerPromptVersion({ news: true, plans: 'on' })).toBe(`${MANAGER_PROMPT_VERSION_NEWS}+plans2`);
    expect(managerPromptVersion({ plans: 'shadow' })).toBe('desk-manager-v4+plans2-shadow');
  });
});
