import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import {
  ReserveTicketsCommand,
  ReserveTicketsResult,
} from 'src/purchase/application/reserve-tickets/ReserveTicketsCommand';
import {
  StartPaymentCommand,
  StartPaymentResult,
} from 'src/purchase/application/start-payment/StartPaymentCommand';
import {
  GetPurchaseStatusQuery,
  GetPurchaseStatusResult,
} from 'src/purchase/application/get-purchase-status/GetPurchaseStatusQuery';
import { requireIdempotencyKey, requireUserId } from 'src/purchase/infrastructure/request-context';
import { ReserveTicketsDto } from 'src/purchase/infrastructure/dto/ReserveTicketsDto';

@Controller('purchases')
export class PurchaseController {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly queryBus: QueryBus,
  ) {}

  /** Polling del front tras el redirect (el redirect nunca confirma). Ajena o inexistente → 404. */
  @Get(':id')
  status(
    @Headers('x-user-id') userId: string | undefined,
    @Param('id', new ParseUUIDPipe()) purchaseId: string,
  ): Promise<GetPurchaseStatusResult> {
    return this.queryBus.execute(new GetPurchaseStatusQuery(requireUserId(userId), purchaseId));
  }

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
