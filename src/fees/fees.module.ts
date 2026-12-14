import { Injectable, Logger, Module } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RealtimeModule } from '../realtime/realtime.gateway.js';
import { billIssuerProvider } from './bill-issuer.js';
import { AdminFeesController, AdminFinanceController, DriverFeesController, PaymentWebhookController } from './fees.controllers.js';
import { FeesService } from './fees.service.js';

// shortcut: runs on every instance; fine while there is one (the job is idempotent), add @nestjs/locks before scaling out.
@Injectable()
class DailyFeesJob {
  private readonly logger = new Logger('DailyFeesJob');

  constructor(private readonly fees: FeesService) {}

  @Cron('5 4 * * *', { timeZone: 'Asia/Karachi', name: 'daily-fees' })
  async run() {
    this.logger.log(`Daily fees: ${JSON.stringify(await this.fees.runDaily())}`);
  }
}

@Module({
  imports: [RealtimeModule],
  controllers: [DriverFeesController, PaymentWebhookController, AdminFeesController, AdminFinanceController],
  providers: [FeesService, DailyFeesJob, billIssuerProvider],
  exports: [FeesService],
})
export class FeesModule {}
