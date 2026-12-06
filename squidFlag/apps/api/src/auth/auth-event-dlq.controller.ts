import {
  BadRequestException,
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PlatformOperatorGuard } from './guards/platform-operator.guard';
import { AuthEventConsumer } from '../evaluator/auth-event-consumer';
import { Public } from './guards/public.decorator';

@Controller('internal/ops/sdk-auth-events')
@UseGuards(PlatformOperatorGuard)
export class AuthEventDlqController {
  constructor(private readonly authEventConsumer: AuthEventConsumer) {}

  @Get('dlq')
  @Public()
  async getDLQMessages(
    @Query('cursor') cursor = '-',
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe)
    limit: number,
  ) {
    if (limit < 1 || limit > 100) {
      throw new BadRequestException(
        'Limit must be an integer between 1 and 100',
      );
    }
    if (cursor !== '-' && !/^\(\d+-\d+$/.test(cursor)) {
      throw new BadRequestException('Invalid DLQ pagination cursor');
    }

    return this.authEventConsumer.getDLQMessages(cursor, limit);
  }
}
