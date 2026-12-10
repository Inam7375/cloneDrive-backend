import { Logger } from '@nestjs/common';

export abstract class SmsSender {
  abstract send(phone: string, message: string): Promise<void>;
}

/** Development only: prints the SMS to the server log. Refused in production (see smsSenderProvider). */
class DevSmsSender extends SmsSender {
  private readonly logger = new Logger('DevSms');

  async send(phone: string, message: string) {
    this.logger.warn(`SMS to ${phone}: ${message}`);
  }
}

// shortcut: no real SMS provider yet; plug in the chosen local gateway here before launch.
export const smsSenderProvider = {
  provide: SmsSender,
  useFactory: (): SmsSender => {
    if (process.env.NODE_ENV === 'production') throw new Error('No SMS provider configured; refusing to log OTPs in production');
    return new DevSmsSender();
  },
};
