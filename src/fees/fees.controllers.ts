import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Ip,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Staff } from '../auth/auth.js';
import { pkMobile } from '../auth/auth.controllers.js';
import { CONFIG, type Config } from '../config.js';
import { FeesService } from './fees.service.js';

@Controller('driver/fees')
export class DriverFeesController {
  constructor(private readonly fees: FeesService) {}

  @Get()
  summary(@CurrentUser('id') driverId: string) {
    return this.fees.summary(driverId);
  }

  /** Start paying every unpaid day in one checkout; the payment company confirms on the webhook. */
  @Post('top-up')
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  topUp(@CurrentUser('id') driverId: string) {
    return this.fees.topUp(driverId);
  }
}

const noticeSchema = z.strictObject({
  txnId: z.string().min(1).max(100),
  billRef: z.string().min(1).max(50),
  amount: z.int().positive(),
  paidAt: z.iso.datetime({ offset: true }),
});

/**
 * Payment partner -> us. The body must be signed: `X-Signature` = hex HMAC-SHA256 of the raw body
 * with PAYMENT_WEBHOOK_SECRET. Unsigned or badly signed calls are refused and never stored.
 * shortcut: generic JSON format until the partner is chosen; map its real format here.
 */
@Public()
@Controller('webhooks/payments')
export class PaymentWebhookController {
  constructor(
    private readonly fees: FeesService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Post()
  @HttpCode(200)
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-signature') signature: string | undefined,
    @Body({ schema: noticeSchema }) notice: z.infer<typeof noticeSchema>,
  ) {
    if (!validSignature(req.rawBody, signature, this.config.PAYMENT_WEBHOOK_SECRET)) throw new UnauthorizedException();
    return this.fees.recordPayment('generic', notice);
  }
}

export function validSignature(raw: Buffer | undefined, signature: string | undefined, secret: string) {
  if (!raw || !signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

const page = z.coerce.number().int().min(1).max(1000).default(1);
const listSchema = z.strictObject({ status: z.enum(['unpaid', 'paid', 'waived']).default('unpaid'), phone: pkMobile.optional(), page });
const extendSchema = z.strictObject({ until: z.iso.datetime({ offset: true }), reason: z.string().trim().min(5).max(500) });
const paymentsSchema = z.strictObject({
  outcome: z.enum(['paid', 'unknown_bill', 'amount_mismatch', 'not_unpaid']).optional(),
  billRef: z.string().regex(/^[A-Za-z0-9-]{1,40}$/).optional(),
  page,
});
const revenueSchema = z
  .strictObject({ from: z.iso.date(), to: z.iso.date() })
  .refine((r) => r.from <= r.to && Date.parse(r.to) - Date.parse(r.from) <= 92 * 86_400_000, 'from..to, at most 92 days');

@Controller('admin/fee-bills')
@Staff('finance')
export class AdminFeesController {
  constructor(private readonly fees: FeesService) {}

  @Get()
  list(@Query({ schema: listSchema }) query: z.infer<typeof listSchema>) {
    return this.fees.listBills(query.status, query.page, query.phone);
  }

  @Post(':id/extend')
  @HttpCode(200)
  extend(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: extendSchema }) body: z.infer<typeof extendSchema>,
  ) {
    return this.fees.extend({ id: staffId, ip }, id, new Date(body.until), body.reason);
  }

  @Post(':id/waive')
  @HttpCode(200)
  waive(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: z.strictObject({ reason: z.string().trim().min(5).max(500) }) }) body: { reason: string },
  ) {
    return this.fees.waive({ id: staffId, ip }, id, body.reason);
  }
}

@Controller('admin')
@Staff('finance')
export class AdminFinanceController {
  constructor(private readonly fees: FeesService) {}

  @Get('payments')
  payments(@Query({ schema: paymentsSchema }) q: z.infer<typeof paymentsSchema>) {
    return this.fees.payments(q.outcome, q.billRef, q.page);
  }

  @Get('revenue')
  revenue(@Query({ schema: revenueSchema }) q: z.infer<typeof revenueSchema>) {
    return this.fees.revenue(q.from, q.to);
  }

}
