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
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isNewsKind, NEWS_KINDS, type NewsKindStatusRow } from '../domain/news-engine.types';
import { NEWS_KIND_STATUS } from '../news-engine.tokens';
import type { EvaluateResult, PromotionService } from './promotion';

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
 * POST /api/news-engine/kinds/:kind/approve-live — the owner's OK for a kind in `paper` to go live (Task 6), valid
 * only after the live-bar question went out on Telegram (the "awaiting owner OK" note). Stamps owner_ok_at and the
 * approver, then re-evaluates at once: the kind goes live only if its rolling record still clears the live bar.
 * Owner JWT only (global JwtAuthGuard, then NewsEngineOwnerGuard); a kind not awaiting an OK → 409.
 */
@Controller('api/news-engine/kinds')
@UseGuards(NewsEngineOwnerGuard)
export class KindStatusController {
  constructor(@Inject(NEWS_KIND_STATUS) private readonly promotion: PromotionService) {}

  @Post(':kind/approve-live')
  @HttpCode(HttpStatus.OK)
  async approveLive(@Param('kind') kind: string, @Req() req: { user?: ReqUser }): Promise<{ status: NewsKindStatusRow; result: EvaluateResult }> {
    if (!isNewsKind(kind)) throw new BadRequestException(`unknown kind "${kind}" (one of ${NEWS_KINDS.join(', ')})`);
    const out = await this.promotion.approveLive(kind, new Date(), req.user?.userId ?? 'owner');
    if (!out) throw new ConflictException(`kind "${kind}" is not awaiting an owner OK (only a paper kind whose live-bar question went out can be approved)`);
    return out;
  }
}
