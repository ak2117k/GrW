import {
  BadRequestException,
  CanActivate,
  ConflictException,
  Controller,
  ExecutionContext,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isNewsKind, NEWS_KINDS, type NewsKindStatusRow } from '../domain/news-engine.types';
import { NEWS_KIND_STATUS } from '../news-engine.tokens';
import type { EvaluateResult, LiveBarFacts, PromotionService } from './promotion';

type ReqUser = { userId?: string; role?: string };

/**
 * Owner only: the JWT user must be HUB_OWNER_USER_ID. Fails CLOSED (M7): with HUB_OWNER_USER_ID unset nobody may
 * approve a kind for live — unlike the softer owner features, this one moves real money, so "any ADMIN" is not enough.
 */
export function isNewsEngineOwner(user: ReqUser | undefined, ownerUserId: string): boolean {
  if (!user?.userId || !ownerUserId) return false;
  return user.userId === ownerUserId;
}

/** Runs after the global JwtAuthGuard (req.user populated from the JWT). */
@Injectable()
export class NewsEngineOwnerGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{ user?: ReqUser }>();
    const owner = this.config.get<string>('HUB_OWNER_USER_ID')?.trim() ?? '';
    if (!isNewsEngineOwner(req.user, owner)) throw new ForbiddenException('Approving a news kind for live is owner-only');
    return true;
  }
}

/**
 * POST /api/news-engine/kinds/:kind/approve-live — the owner's OK for a kind in `paper` to go live (Task 6). Accepted
 * whenever the live bar holds at that moment (whether or not the Telegram question went out); stamps owner_ok_at and
 * the approver, then re-evaluates (promotes at once). The bar facts checked are returned either way; a kind not in
 * paper, stale, or whose live bar is not met (or waiting on open paper trades) → 409 with those facts; a repeatedly
 * lost write race → 503 (retry).
 * Owner JWT only (global JwtAuthGuard, then NewsEngineOwnerGuard).
 */
@Controller('api/news-engine/kinds')
@UseGuards(NewsEngineOwnerGuard)
export class KindStatusController {
  constructor(@Inject(NEWS_KIND_STATUS) private readonly promotion: PromotionService) {}

  @Post(':kind/approve-live')
  @HttpCode(HttpStatus.OK)
  async approveLive(
    @Param('kind') kind: string,
    @Req() req: { user?: ReqUser },
  ): Promise<{ status: NewsKindStatusRow; result: EvaluateResult; facts: LiveBarFacts }> {
    if (!isNewsKind(kind)) throw new BadRequestException(`unknown kind "${kind}" (one of ${NEWS_KINDS.join(', ')})`);
    const out = await this.promotion.approveLive(kind, new Date(), req.user?.userId ?? 'owner');
    if (!out.approved && out.reason === 'busy') {
      // Lost the compare-and-set race repeatedly (evaluate writing at the same moment): retryable.
      throw new ServiceUnavailableException({ message: 'kind status is changing; retry', reason: out.reason, facts: out.facts });
    }
    if (!out.approved) {
      throw new ConflictException({ message: `kind "${kind}" cannot be approved for live: ${out.reason}`, reason: out.reason, facts: out.facts });
    }
    return { status: out.status, result: out.result, facts: out.facts };
  }
}
