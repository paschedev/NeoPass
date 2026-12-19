import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ParseIdPipe } from '../common/parse-id.pipe';
import { WithdrawalsService } from './withdrawals.service';

// The withdrawals of an event, next to its sales in the organizer's panel.
@Controller('events')
export class WithdrawalsController {
  constructor(private readonly withdrawalsService: WithdrawalsService) {}

  @UseGuards(JwtAuthGuard)
  @Get('organizer/:id/withdrawals')
  listForEvent(
    @Param('id', ParseIdPipe) id: string,
    @CurrentUser('userId') userId: string,
  ) {
    return this.withdrawalsService.listForEvent(id, userId);
  }
}
