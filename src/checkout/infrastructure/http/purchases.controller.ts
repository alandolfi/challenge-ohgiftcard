import { Body, Controller, Headers, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import {
  ReserveTicketsCommand,
  ReserveTicketsResult,
} from '../../application/commands/reserve-tickets/reserve-tickets.command';
import { requireIdempotencyKey, requireUserId } from './request-context';
import { ReserveTicketsDto } from './reserve-tickets.dto';

@Controller('purchases')
export class PurchasesController {
  constructor(private readonly commandBus: CommandBus) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  reserve(
    @Headers('x-user-id') userId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: ReserveTicketsDto,
  ): Promise<ReserveTicketsResult> {
    return this.commandBus.execute(
      new ReserveTicketsCommand(requireUserId(userId), body.sectorId, body.quantity, requireIdempotencyKey(idempotencyKey)),
    );
  }
}
