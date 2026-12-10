import { Injectable, Logger, Module } from '@nestjs/common';
import { Cron, Interval } from '@nestjs/schedule';
import { DriversModule } from '../drivers/drivers.module.js';
import { RealtimeModule } from '../realtime/realtime.gateway.js';
import { liveKitProvider } from './livekit.js';
import { AdminSosController, SosController, TrackController, TrustedContactsController } from './sos.controllers.js';
import { SosService } from './sos.service.js';

// shortcut: runs on every instance; fine while there is one (both jobs are idempotent), add @nestjs/locks before scaling out.
@Injectable()
class SosJobs {
  private readonly logger = new Logger('SosJobs');
  private checking = false;

  constructor(private readonly sos: SosService) {}

  @Interval('sos-stream-check', 15_000)
  async checkStreams() {
    if (this.checking) return; // a slow LiveKit must not stack runs
    this.checking = true;
    try {
      await this.sos.checkStreams();
    } catch (error) {
      this.logger.error('SOS stream check failed', error as Error);
    } finally {
      this.checking = false;
    }
  }

  @Cron('30 4 * * *', { timeZone: 'Asia/Karachi', name: 'sos-recording-purge' })
  async purge() {
    this.logger.log(`Recordings purged: ${await this.sos.purgeRecordings()}`);
  }
}

@Module({
  imports: [RealtimeModule, DriversModule],
  controllers: [TrustedContactsController, SosController, TrackController, AdminSosController],
  providers: [SosService, SosJobs, liveKitProvider],
})
export class SosModule {}
