import { Injectable, Logger } from '@nestjs/common';
import { NSE_MCP_URLS, nseCallsFor, renderNse, type NseCall, type NseServer } from './nse-advisor-data';

type Fetch = typeof fetch;

/** One NSE tool call's time box; the whole set runs in parallel. */
export const NSE_CALL_MS = 8_000;

/** NSE_MCP=off turns the advisor's NSE data off (default on). */
export function nseMcpOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.NSE_MCP ?? 'on').trim().toLowerCase() !== 'off';
}

/** The text of an MCP tools/call reply (plain JSON or one SSE `data:` line), or an error. */
export function mcpText(body: string): { text: string | null; error: string | null } {
  let raw = body.trim();
  if (!raw.startsWith('{')) {
    const line = raw.split('\n').find((l) => l.startsWith('data:'));
    raw = line ? line.slice(5).trim() : '';
  }
  try {
    const j = JSON.parse(raw) as { result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }; error?: { message?: string } };
    if (j.error) return { text: null, error: String(j.error.message ?? 'MCP error') };
    const text = (j.result?.content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();
    if (j.result?.isError) return { text: null, error: text.slice(0, 200) || 'tool error' };
    return text ? { text, error: null } : { text: null, error: 'empty answer' };
  } catch {
    return { text: null, error: 'unreadable answer' };
  }
}

/**
 * NSE's public MCP servers for the advisor (owner 9 Dec 2026): stateless JSON-RPC `tools/call` over HTTP, no login.
 * Research only — nothing in the trading path reads it. Never throws.
 */
@Injectable()
export class NseMcpClient {
  private readonly logger = new Logger(NseMcpClient.name);
  private seq = 0;
  /** The HTTP call (replaced in tests). */
  http: Fetch = (...a) => fetch(...a);

  async call(server: NseServer, tool: string, args: Record<string, unknown>, ms = NSE_CALL_MS): Promise<{ text: string | null; error: string | null }> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try {
      const res = await this.http(NSE_MCP_URLS[server], {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.seq, method: 'tools/call', params: { name: tool, arguments: args } }),
        signal: ac.signal,
      });
      if (!res.ok) return { text: null, error: `NSE answered HTTP ${res.status}` };
      return mcpText(await res.text());
    } catch (e) {
      const error = ac.signal.aborted ? `no answer in ${Math.round(ms / 1000)} s` : e instanceof Error ? e.message : String(e);
      this.logger.warn(`[nse-mcp] ${server}/${tool}: ${error}`);
      return { text: null, error };
    } finally {
      clearTimeout(t);
    }
  }

  /** The <nse_data> text for a question (null when it needs none, or NSE_MCP=off). */
  async forQuestion(question: string, stock: string | null): Promise<string | null> {
    if (!nseMcpOn()) return null;
    const calls: NseCall[] = nseCallsFor(question, stock);
    if (calls.length === 0) return null;
    const results = await Promise.all(calls.map(async (call) => ({ call, ...(await this.call(call.server, call.tool, call.args)) })));
    this.logger.log(`[nse-mcp] ${calls.length} call(s): ${results.map((r) => `${r.call.tool} ${r.text ? 'ok' : r.error}`).join(', ')}`);
    return renderNse(results);
  }
}
