import { Injectable, Logger } from '@nestjs/common';
import type { Signal } from './backtest';

const BASE = 'https://chartink.com';
const AGENT = 'Mozilla/5.0';
const TIMEOUT_MS = 30_000;
/** Between two requests, to stay a polite visitor. */
const GAP_MS = 800;
const MAX_PAGES = 20;
/** Chartink's own limit for its history. */
const HISTORY_DAYS = 160;
/** Chartink sometimes answers "nothing" for a screener that has matches (seen 2026-12-24), so nothing is asked again. */
const BLANK_TRIES = 3;

export interface ChartinkScreener { slug: string; name: string; clause: string | null }
export interface ChartinkLogin { email: string; password: string }
/** Gives the saved login to `use`, or null when no account is linked. */
export type LoginSource = <T>(use: (login: ChartinkLogin | null) => Promise<T>) => Promise<T>;
export class ChartinkError extends Error {
  constructor(message: string, readonly kind: 'LOGIN' | 'NOT_FOUND' | 'DOWN' = 'DOWN') { super(message); }
}

export const validSlug = (s: string) => /^[a-z0-9][a-z0-9-]{0,150}$/.test(s);
/** The slug in a pasted link, or null when it isn't a Chartink screener. */
export function slugFrom(link: string): string | null {
  const m = link.trim().match(/^(?:https?:\/\/)?(?:www\.)?chartink\.com\/screener\/([a-z0-9-]+)\/?(?:[?#].*)?$/i);
  const slug = m?.[1].toLowerCase() ?? '';
  return validSlug(slug) ? slug : null;
}
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const istDay = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
const attr = (html: string, name: string): string | null => {
  const i = html.indexOf(`${name}="`);
  return i < 0 ? null : decode(html.slice(i + name.length + 2, html.indexOf('"', i + name.length + 2)));
};

/** Chartink's website, read the way a browser reads it: there is no official API. One request at a time. */
@Injectable()
export class ChartinkClient {
  private readonly log = new Logger(ChartinkClient.name);
  private jar = new Map<string, string>();
  private csrf = '';
  private signedIn = false;
  /** Chartink refused the saved login: not tried again until it changes, so the account can't get locked. */
  private refused: ChartinkError | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private last = 0;
  /** Replaced in tests. */
  fetcher: typeof fetch = (url, init) => fetch(url, init);
  gapMs = GAP_MS;
  private login: LoginSource = (use) => use(null);

  useLogin(source: LoginSource): void {
    this.login = source;
    this.refused = null;
    this.forget();
  }
  forget(): void {
    this.jar = new Map();
    this.csrf = '';
    this.signedIn = false;
  }

  /** Tries a login without touching the running session. Throws LOGIN when Chartink refuses it. */
  async check(login: ChartinkLogin): Promise<void> {
    const probe = new ChartinkClient();
    probe.fetcher = this.fetcher;
    probe.gapMs = this.gapMs;
    await probe.signIn(login);
  }

  /** Every screener of the linked account. */
  mine(): Promise<ChartinkScreener[]> {
    return this.alone(async () => {
      if (!(await this.ensureSignedIn())) throw new ChartinkError('No Chartink account is linked', 'LOGIN');
      const out = new Map<string, ChartinkScreener>();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const list = await this.dashboard(page);
        for (const s of list.data) if (typeof s.slug === 'string' && validSlug(s.slug)) out.set(s.slug, { slug: s.slug, name: String(s.name ?? s.slug), clause: s.atlas_query || null });
        if (page >= list.lastPage) break;
      }
      return [...out.values()];
    });
  }

  screener(slug: string): Promise<ChartinkScreener> {
    return this.alone(() => this.read(slug));
  }

  /** NSE symbols that match right now. */
  live(slug: string, clause: string): Promise<string[]> {
    return this.notBlank(slug, async () => {
      const j = await this.post('screener/process', { scan_clause: clause });
      if (!Array.isArray(j.data)) throw new ChartinkError(`Chartink could not run the screener: ${String(j.scan_error ?? j.message ?? 'no list in its answer').slice(0, 200)}`);
      return [...new Set((j.data as { nsecode?: string }[]).map((r) => r.nsecode ?? '').filter(Boolean))];
    });
  }

  /** The stocks that matched on each of the last trading days, by today's company figures. */
  history(slug: string, clause: string): Promise<{ from: string; to: string; signals: Signal[] }> {
    let range = { from: '', to: '' };
    return this.notBlank(slug, async () => {
      const j = await this.post('backtest/process', { scan_clause: clause, max_rows: String(HISTORY_DAYS) });
      const times = (j.metaData as { tradeTimes?: number[] }[] | undefined)?.[0]?.tradeTimes;
      const lists = j.aggregatedStockList as string[][] | undefined;
      if (!times?.length || !Array.isArray(lists) || lists.length !== times.length) throw new ChartinkError(`Chartink sent no history: ${String(j.scan_error ?? j.message ?? 'unknown answer').slice(0, 200)}`);
      range = { from: istDay(times[0]), to: istDay(times[times.length - 1]) };
      // Each day is a flat list: symbol, size, sector, symbol, size, sector...
      return lists.flatMap((l, i) => l.filter((_, k) => k % 3 === 0).map((symbol) => ({ day: istDay(times[i]), symbol })));
    }).then((signals) => ({ ...range, signals }));
  }

  // ---- plumbing ----

  private alone<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private notBlank<T>(slug: string, ask: () => Promise<T[]>): Promise<T[]> {
    return this.alone(async () => {
      for (let n = 1; ; n++) {
        if (!this.csrf || n > 1) await this.read(slug);
        const out = await ask();
        if (out.length || n >= BLANK_TRIES) {
          if (out.length && n > 1) this.log.warn(`[chartink] ${slug}: a blank answer was wrong, try ${n} had ${out.length}`);
          return out;
        }
      }
    });
  }

  private async read(slug: string): Promise<ChartinkScreener> {
    if (!validSlug(slug)) throw new ChartinkError('That is not a Chartink screener', 'NOT_FOUND');
    // A refused login must not stop public screeners.
    await this.ensureSignedIn().catch((err) => this.log.warn(`[chartink] not signed in: ${err.message}`));
    const r = await this.send(`/screener/${slug}`);
    if (r.status === 404 || r.status === 403 || (r.status >= 300 && r.status < 400)) throw new ChartinkError(`Chartink does not show "${slug}": deleted, renamed, or private without a linked login`, 'NOT_FOUND');
    const html = await r.text();
    const text = attr(html, ':scan-json');
    if (r.status !== 200 || !text) throw new ChartinkError(`Chartink's page could not be read (${r.status})`);
    this.csrf = html.match(/name="csrf-token" content="([^"]+)"/)?.[1] ?? this.csrf;
    const s = JSON.parse(text) as { name?: string; atlas_query?: string };
    if (!s.atlas_query) throw new ChartinkError('Chartink hides the rules of this screener');
    return { slug, name: s.name ?? slug, clause: s.atlas_query };
  }

  private async ensureSignedIn(): Promise<boolean> {
    if (this.signedIn) return true;
    if (this.refused) throw this.refused;
    return this.login(async (login) => {
      if (!login) return false;
      try {
        await this.signIn(login);
      } catch (err) {
        if (err instanceof ChartinkError && err.kind === 'LOGIN') this.refused = err;
        throw err;
      }
      return true;
    });
  }

  private async signIn(login: ChartinkLogin): Promise<void> {
    this.forget();
    await (await this.send('/login')).text();
    const r = await this.send('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-requested-with': 'XMLHttpRequest', 'x-xsrf-token': decodeURIComponent(this.jar.get('XSRF-TOKEN') ?? '') },
      body: JSON.stringify({ email: login.email, password: login.password, remember: true }),
    });
    const answer = (await r.json().catch(() => ({}))) as { two_factor?: boolean };
    if (r.status === 422 || r.status === 401) throw new ChartinkError('Chartink refused this email and password', 'LOGIN');
    if (r.status === 429) throw new ChartinkError('Chartink says there were too many login tries. Wait a few minutes');
    if (answer.two_factor) throw new ChartinkError('This Chartink account asks for a second code, which the app cannot give', 'LOGIN');
    if (r.status >= 400) throw new ChartinkError(`Chartink's login did not answer properly (${r.status})`);
    this.signedIn = true;
    // The only proof that counts: the private page opens.
    await this.dashboard(1).catch((err) => {
      this.signedIn = false;
      throw err;
    });
  }

  private async dashboard(page: number): Promise<{ data: { slug?: string; name?: string; atlas_query?: string }[]; lastPage: number }> {
    const r = await this.send(`/scan_dashboard${page > 1 ? `?page=${page}` : ''}`);
    if (r.status >= 300 && r.status < 400) {
      this.signedIn = false;
      throw new ChartinkError('Chartink did not accept the login', 'LOGIN');
    }
    const json = attr(await r.text(), 'data-page');
    const list = json ? (JSON.parse(json) as { props?: { paginated_scans?: { data?: []; last_page?: number; meta?: { last_page?: number } } } }).props?.paginated_scans : undefined;
    if (!Array.isArray(list?.data)) throw new ChartinkError('Chartink changed its screener list page, so the list could not be read');
    return { data: list.data, lastPage: list.last_page ?? list.meta?.last_page ?? 1 };
  }

  private async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    const r = await this.send(`/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-csrf-token': this.csrf, 'x-requested-with': 'XMLHttpRequest' },
      body: new URLSearchParams(form).toString(),
    });
    const text = await r.text();
    if (r.status !== 200) {
      this.forget(); // an expired session: the next try starts clean
      throw new ChartinkError(`Chartink answered ${r.status}`);
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ChartinkError('Chartink sent a page instead of data');
    }
  }

  private async send(path: string, init: RequestInit = {}): Promise<Response> {
    const wait = this.last + this.gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now();
    try {
      const r = await this.fetcher(BASE + path, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': AGENT, ...(init.headers as Record<string, string>), cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      });
      for (const c of r.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        if (i > 0) this.jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
      return r;
    } catch (err) {
      throw new ChartinkError(`Chartink could not be reached: ${err instanceof Error ? err.message : err}`);
    }
  }
}
