import { Body, Controller, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import {
  ReserveTicketsCommand,
  ReserveTicketsResult,
} from '../../application/commands/reserve-tickets/reserve-tickets.command';
import {
  StartPaymentCommand,
  StartPaymentResult,
} from '../../application/commands/start-payment/start-payment.command';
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

  /** Idempotente: dos dispositivos o reintentos reciben el MISMO pago (misma URL). */
  @Post(':id/payment')
  @HttpCode(HttpStatus.OK)
  startPayment(
    @Headers('x-user-id') userId: string | undefined,
    @Param('id', new ParseUUIDPipe()) purchaseId: string,
  ): Promise<StartPaymentResult> {
    return this.commandBus.execute(new StartPaymentCommand(requireUserId(userId), purchaseId));
  }
}
