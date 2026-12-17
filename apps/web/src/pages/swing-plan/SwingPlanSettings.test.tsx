import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SwingPlanSettingsInfo } from '../../services/swingPlan';
import { SwingPlanSettingsForm } from './SwingPlanSettings';

const info: SwingPlanSettingsInfo = {
  settings: { mode: 'OFF', paused: false, perTrade: 20000, maxTotal: 500000, maxPerDay: 3, keepFree: 100000, dailyLoss: 10000 },
  locked: true,
  autoAllowed: false,
  used: 139500,
  trades: 7,
  lastChange: { at: '2026-12-17T13:10:00Z', before: { perTrade: 25000 }, after: { perTrade: 20000 } },
};
const html = (over: Partial<SwingPlanSettingsInfo> = {}, confirm?: string[]) =>
  renderToStaticMarkup(<SwingPlanSettingsForm info={{ ...info, ...over }} confirm={confirm ?? []} busy={false} message={null} onSave={() => undefined} onCancel={() => undefined} />);
const radio = (text: string, value: string) => new RegExp(`<input[^>]*value="${value}"[^>]*>`).exec(text)![0];

describe('SwingPlanSettingsForm', () => {
  it('shows the values, what one stop loses and the room left', () => {
    const text = html();
    expect(text).toContain('value="20000"');
    expect(text).toContain('one stop loses about ₹4,000');
    expect(text).toContain('room for 25 trades, 7 used');
  });
  it('keeps Button and Automatic closed while real buying is locked', () => {
    expect(html()).toContain('Real buying is locked');
    expect(radio(html(), 'BUTTON')).toContain('disabled');
    expect(radio(html(), 'AUTO')).toContain('disabled');
  });
  it('opens Automatic only when it is earned', () => {
    expect(radio(html({ locked: false }), 'BUTTON')).not.toContain('disabled');
    expect(radio(html({ locked: false }), 'AUTO')).toContain('disabled');
    expect(radio(html({ locked: false, autoAllowed: true }), 'AUTO')).not.toContain('disabled');
  });
  it('asks before a change that raises the risk', () => {
    const text = html({}, ['Money per trade: Rs 20,000 -> Rs 25,000']);
    expect(text).toContain('Money per trade: Rs 20,000 -&gt; Rs 25,000');
    expect(text).toContain('Yes, save');
  });
  it('shows the last change', () => expect(html()).toContain('money per trade 25,000 → 20,000'));
});
