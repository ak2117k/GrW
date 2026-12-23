import type { SignalSheet } from '../../market-sheet/services/market-sheet.service';

export const SECOND_CHECK_JOB = 'signal.second-check';
export const SECOND_CHECK_SUFFIX = '+sheet1';

/** Added after the real judge's own prompt, so the only difference between the two answers' input is the sheet. */
export const SHEET_SECTION = [
  'MARKET SHEET (packet.sheet, worked out by our code from stored prices)',
  '- levels: the UNDERLYING\'s daily trend, atr14 (daily), price lines (levels[], each with why), the nearest support / resistance and how far each is in daily ATRs. priceFrom "last close" = no live price was known.',
  '- today: the underlying\'s day so far from closed 15-minute candles, and trend15m.',
  '- oi: option-chain ratios and walls; `from` says where they were read and ageMin how old they are.',
  '- clues: what the message itself states (on = whether its numbers are option premium or price) and what it leaves out.',
  '- plan: our stop and targets when the message leaves them out. from "message" = the channel\'s own, "level" = worked out from a line on the chart, "guess" = a flat rule with no line behind it. onChart gives them as prices of the underlying, and inTheWay the lines standing before the target.',
  '- Weigh: is the trade with or against the daily and 15-minute trend; is there room to the next line; does the stop sit behind a line. A part with status "unavailable" or "none" has no data: never use it and never count it for or against the trade.',
  '- Where the sheet and packet.market cover the same thing and differ, prefer the fresher one and say so in reasons.',
].join('\n');

/** A sheet worth a second call: at least one part has data. */
export function sheetHasData(s: SignalSheet | null): s is SignalSheet {
  return !!s && [s.levels.status, s.today.status, s.oi.status].includes('present');
}

/** The real judge's packet plus the sheet; everything else is untouched. */
export function secondPacket(packet: Record<string, unknown>, sheet: SignalSheet): Record<string, unknown> {
  const { mode: _mode, ...shown } = sheet;
  return { ...packet, promptVersion: `${String(packet.promptVersion ?? '')}${SECOND_CHECK_SUFFIX}`, sheet: shown };
}
