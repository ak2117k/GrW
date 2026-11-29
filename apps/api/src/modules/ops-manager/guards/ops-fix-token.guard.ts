import { CanActivate, ExecutionContext, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';

/** Env var holding the hex sha256 of the GitHub worker's bearer token. The server never stores the token itself. */
export const OPS_FIX_TOKEN_ENV = 'OPS_FIX_TOKEN_SHA256';

const HEX_SHA256 = /^[0-9a-f]{64}$/i;

/** The configured digest (32 bytes), or null when unset / not a 64-char hex string (the feature stays dark). */
export function configuredFixTokenDigest(raw: string | undefined): Buffer | null {
  const v = String(raw ?? '').trim();
  return HEX_SHA256.test(v) ? Buffer.from(v, 'hex') : null;
}

/** The bearer token from an Authorization header, or '' when absent / not a Bearer header. */
export function bearerFrom(header: unknown): string {
  const h = Array.isArray(header) ? header[0] : header;
  if (typeof h !== 'string') return '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h.trim());
  return m ? m[1] : '';
}

/**
 * Guards the code-fix queue routes the GitHub worker calls (ops manager Task 7). Not the owner JWT: the controller is
 * `@Public()` so the global JwtAuthGuard/RolesGuard let it through, and this guard (controller-scoped, so it runs
 * after the global ones) is the only gate.
 *
 * - `OPS_FIX_TOKEN_SHA256` unset or malformed → 404 for both routes (feature dark, route looks absent).
 * - Missing / wrong bearer → 401. sha256(bearer) is compared with the stored digest by `timingSafeEqual`
 *   (both 32 bytes, so no length leak). The token is never logged.
 *
 * Env is read per request (no boot-time snapshot), so specs and a recreated container see the current value.
 */
@Injectable()
export class OpsFixTokenGuard implements CanActivate {
  private readonly logger = new Logger(OpsFixTokenGuard.name);
  private warnedMalformed = false;

  canActivate(context: ExecutionContext): boolean {
    const raw = process.env[OPS_FIX_TOKEN_ENV];
    const expected = configuredFixTokenDigest(raw);
    const req = context.switchToHttp().getRequest();
    if (!expected) {
      if (String(raw ?? '').trim() && !this.warnedMalformed) {
        this.warnedMalformed = true;
        this.logger.warn(`${OPS_FIX_TOKEN_ENV} is set but is not a 64-char hex sha256 — code-fix queue stays dark`);
      }
      // Same body as Nest's own route miss (`Cannot GET /x`), so a dark feature is indistinguishable from no route.
      throw new NotFoundException(`Cannot ${req?.method ?? 'GET'} ${req?.originalUrl ?? req?.url ?? ''}`);
    }
    const token = bearerFrom(req?.headers?.authorization);
    if (!token) throw new UnauthorizedException();
    const got = createHash('sha256').update(token, 'utf8').digest();
    if (!timingSafeEqual(got, expected)) throw new UnauthorizedException();
    return true;
  }
}
