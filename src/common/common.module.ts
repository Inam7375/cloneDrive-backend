import { Global, Module } from '@nestjs/common';
import { smsSenderProvider, SmsSender } from '../auth/sms-sender.js';
import { CONFIG, loadConfig, type Config } from '../config.js';
import { IntegrityService, integrityDecoderProvider } from '../integrity/integrity.js';
import { FieldCipher } from './field-cipher.js';

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: loadConfig },
    { provide: FieldCipher, useFactory: (c: Config) => new FieldCipher(c.FIELD_ENCRYPTION_KEY), inject: [CONFIG] },
    smsSenderProvider,
    integrityDecoderProvider,
    IntegrityService,
  ],
  exports: [CONFIG, FieldCipher, SmsSender, IntegrityService],
})
export class CommonModule {}
