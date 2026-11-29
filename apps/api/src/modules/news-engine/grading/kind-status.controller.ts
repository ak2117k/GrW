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

/** Owner only (same rule as the other owner features): HUB_OWNER_USER_ID when set, else an ADMIN. */
export function isNewsEngineOwner(user: ReqUser | undefined, ownerUserId: string): boolean {
  if (!user?.userId) return false;
  if (ownerUserId) return user.userId === ownerUserId;
  return user.role === 'ADMIN';
}

/** Runs after the global JwtAuthGuard (req.user populated from the JWT) and RolesGuard. */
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
 * POST /api/news-engine/kinds/:kind/approve-live — the owner's OK for a kind in `paper` to go live (Task 6). Stamps
 * owner_ok_at and re-evaluates at once: the kind goes live only if its rolling record also clears the live bar
 * (else it waits, and the OK stands until a demotion clears it). Owner JWT only (global JwtAuthGuard, then NewsEngineOwnerGuard — the TelegramOwnerGuard rule); a kind not in `paper` → 409.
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
    if (!out) throw new ConflictException(`kind "${kind}" is not in paper; only a paper kind can be approved for live`);
    return out;
  }
}
