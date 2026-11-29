import { NotFoundException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { createHash } from 'crypto';
import { bearerFrom, configuredFixTokenDigest, OPS_FIX_TOKEN_ENV, OpsFixTokenGuard } from './ops-fix-token.guard';

const TOKEN = 'gh-worker-token-abc';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function ctx(authorization?: unknown): ExecutionContext {
  const req = { method: 'GET', originalUrl: '/api/ops-manager/code-fix-queue', headers: authorization === undefined ? {} : { authorization } };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

describe('OpsFixTokenGuard', () => {
  const saved = process.env[OPS_FIX_TOKEN_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[OPS_FIX_TOKEN_ENV];
    else process.env[OPS_FIX_TOKEN_ENV] = saved;
  });

  it('env unset → 404 (feature dark), even with a bearer', () => {
    delete process.env[OPS_FIX_TOKEN_ENV];
    expect(() => new OpsFixTokenGuard().canActivate(ctx(`Bearer ${TOKEN}`))).toThrow(NotFoundException);
  });

  it('the dark 404 body matches Nest default route-miss shape', () => {
    delete process.env[OPS_FIX_TOKEN_ENV];
    let res: unknown;
    try {
      new OpsFixTokenGuard().canActivate(ctx(`Bearer ${TOKEN}`));
    } catch (e) {
      res = (e as NotFoundException).getResponse();
    }
    expect(res).toEqual({ message: 'Cannot GET /api/ops-manager/code-fix-queue', error: 'Not Found', statusCode: 404 });
  });

  it('env malformed (not 64 hex) → 404', () => {
    process.env[OPS_FIX_TOKEN_ENV] = 'not-a-hash';
    expect(() => new OpsFixTokenGuard().canActivate(ctx(`Bearer ${TOKEN}`))).toThrow(NotFoundException);
  });

  it('wrong token → 401', () => {
    process.env[OPS_FIX_TOKEN_ENV] = sha(TOKEN);
    expect(() => new OpsFixTokenGuard().canActivate(ctx('Bearer wrong'))).toThrow(UnauthorizedException);
  });

  it('missing / non-bearer header → 401', () => {
    process.env[OPS_FIX_TOKEN_ENV] = sha(TOKEN);
    expect(() => new OpsFixTokenGuard().canActivate(ctx())).toThrow(UnauthorizedException);
    expect(() => new OpsFixTokenGuard().canActivate(ctx(`Basic ${TOKEN}`))).toThrow(UnauthorizedException);
  });

  it('the raw hash as the bearer is refused (only the token hashes to it)', () => {
    process.env[OPS_FIX_TOKEN_ENV] = sha(TOKEN);
    expect(() => new OpsFixTokenGuard().canActivate(ctx(`Bearer ${sha(TOKEN)}`))).toThrow(UnauthorizedException);
  });

  it('right token → allowed; hash env is case-insensitive and trimmed', () => {
    process.env[OPS_FIX_TOKEN_ENV] = ` ${sha(TOKEN).toUpperCase()} `;
    expect(new OpsFixTokenGuard().canActivate(ctx(`Bearer ${TOKEN}`))).toBe(true);
    expect(new OpsFixTokenGuard().canActivate(ctx(`bearer ${TOKEN}`))).toBe(true);
  });

  it('helpers', () => {
    expect(configuredFixTokenDigest(undefined)).toBeNull();
    expect(configuredFixTokenDigest(sha('x'))?.length).toBe(32);
    expect(bearerFrom(['Bearer a'])).toBe('a');
    expect(bearerFrom('Bearer a b')).toBe('');
    expect(bearerFrom(42)).toBe('');
  });
});
