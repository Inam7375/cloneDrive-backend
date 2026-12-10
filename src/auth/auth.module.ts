import { Module } from '@nestjs/common';
import { AuthController, SessionsController } from './auth.controllers.js';
import { JwtAuth } from './auth.js';
import { OtpService } from './otp.service.js';
import { RefreshTokenDbStore } from './refresh-token.store.js';

@Module({
  controllers: [AuthController, SessionsController],
  providers: [JwtAuth, OtpService, RefreshTokenDbStore],
})
export class AuthModule {}
