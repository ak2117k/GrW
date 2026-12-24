import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { AdminOnly, type AuthenticatedUser, CurrentUser } from '../../../common/decorators';
import { ScreenerService } from './screener.service';

/** The Screeners tab of the Swing Plan page. Paper trading only. */
@AdminOnly()
@Controller('api/swing-plan/screeners')
export class ScreenerController {
  constructor(private readonly screeners: ScreenerService) {}

  @Get() overview() { return this.screeners.overview(); }
  @Post('link') connect(@CurrentUser() user: AuthenticatedUser, @Body() body: unknown) { return this.screeners.connect(user.userId, body); }
  @Delete('link') disconnect(@CurrentUser() user: AuthenticatedUser) { return this.screeners.disconnect(user.userId); }
  @Post('refresh') refresh() { return this.screeners.refresh(); }
  @Post('add') add(@Body() body: { link?: unknown }) { return this.screeners.addLink(body?.link); }
  @Get(':id') detail(@Param('id') id: string) { return this.screeners.detail(id); }
  @Get(':id/matches') matches(@Param('id') id: string) { return this.screeners.matches(id); }
  @Post(':id/report') report(@Param('id') id: string, @Body() body: { rule?: unknown }) { return this.screeners.makeReport(id, body?.rule); }
  @Post(':id/advice') advice(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) { return this.screeners.advise(id, user.userId); }
  @Post(':id/start') start(@Param('id') id: string, @Body() body: { rule?: unknown }) { return this.screeners.start(id, body?.rule); }
  @Post(':id/stop') stop(@Param('id') id: string) { return this.screeners.stop(id); }
}
