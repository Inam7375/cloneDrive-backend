import { Module } from '@nestjs/common';
import { appTokensProvider } from './app-tokens.js';
import { AuthController, SessionsController } from './auth.controllers.js';
import { JwtAuth, StaffSessionAuth } from './auth.js';
import { StaffAuthController } from './staff-auth.controller.js';
import { StaffAuthDbStore } from './staff-auth.store.js';
import { OtpService } from './otp.service.js';
import { PasswordAuthService } from './password-auth.service.js';
import { FirebaseAuthService, firebaseVerifierProvider } from './firebase-auth.service.js';
import { RefreshTokenDbStore } from './refresh-token.store.js';

@Module({
  controllers: [AuthController, SessionsController, StaffAuthController],
  providers: [
    JwtAuth,
    StaffSessionAuth,
    OtpService,
    appTokensProvider,
    PasswordAuthService,
    FirebaseAuthService,
    firebaseVerifierProvider,
    RefreshTokenDbStore,
    StaffAuthDbStore,
  ],
})
export class AuthModule {}
