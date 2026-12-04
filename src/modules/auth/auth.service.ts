import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB, DrizzleTx } from '../../database/database.module';
import {
  passwordResetTokens,
  recurringRules,
  refreshTokens,
  transactions,
  users,
} from '../../database/schema';
import type { SocialProvider } from '../../database/schema/users.schema';
import type { SocialIdentity } from './social-auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  EmitNotification,
  NotificationTemplates,
} from '../notifications/notification-templates';
import { EmailService } from '../email/email.service';
import type {
  IAuthUser,
  IJwtPayload,
  IRefreshPayload,
} from '../../common/interfaces/jwt-payload';
import { LoginDTO } from './dtos/login.dto';
import { RegisterDTO } from './dtos/register.dto';
import { RefreshTokenDTO } from './dtos/refresh-token.dto';
import { UpdateProfileDTO } from './dtos/update-profile.dto';
import { ChangePasswordDTO } from './dtos/change-password.dto';
import {
  IAuthTokens,
  IForgotPasswordResponse,
  ISuccessResponse,
} from '../../common/interfaces/controllers/auth.interface';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly jwt: JwtService,
    private readonly configService: ConfigService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
  ) {}

  /* ========================================== PRIVATE HELPER METHODS ========================================== */
  /** Fire-and-forget security notification — never breaks the auth flow. */
  private async notify(userId: string, n: EmitNotification) {
    try {
      await this.notificationsService.emit(userId, n);
    } catch (err) {
      this.logger.error('Failed to emit security notification', err as Error);
    }
  }

  /** Signs an access token and a stored, rotatable refresh token. */
  private async buildSession(
    userId: string,
    email: string | null,
    db: DrizzleDB | DrizzleTx = this.db,
    socialProvider: SocialProvider | null = null,
  ) {
    const payload: IJwtPayload = {
      sub: userId,
      email,
      purpose: 'access',
      ...(socialProvider ? { socialProvider } : {}),
    };
    const accessToken = await this.jwt.signAsync(payload, {
      secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
      expiresIn: this.configService.getOrThrow<number>('JWT_ACCESS_TTL'),
    });

    const [row] = await db
      .insert(refreshTokens)
      .values({
        userId,
        tokenHash: '',
        expiresAt: this.refreshExpiry(),
      })
      .returning({ id: refreshTokens.id });

    const refreshToken = await this.jwt.signAsync(
      { ...payload, purpose: 'refresh', jti: row.id },
      {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        expiresIn: this.configService.getOrThrow<number>('JWT_REFRESH_TTL'),
      },
    );
    await db
      .update(refreshTokens)
      .set({ tokenHash: await bcrypt.hash(refreshToken, 10) })
      .where(eq(refreshTokens.id, row.id));

    return { accessToken, refreshToken };
  }

  /** Convert the JWT_REFRESH_TTL into an absolute Date. */
  private refreshExpiry(): Date {
    const ttl = this.configService.getOrThrow<string>('JWT_REFRESH_TTL');
    const match = /^(\d+)([smhd])$/.exec(ttl.trim());
    const seconds = match
      ? Number(match[1]) *
        { s: 1, m: 60, h: 3600, d: 86400 }[match[2] as 's' | 'm' | 'h' | 'd']
      : 60 * 60 * 24 * 30;
    return new Date(Date.now() + seconds * 1000);
  }

  /* =========================================== PUBLIC AUTH METHODS ============================================ */
  async register(dto: RegisterDTO): Promise<IAuthTokens> {
    const passwordHash = await bcrypt.hash(dto.password, 12);
    const [user] = await this.db
      .insert(users)
      .values({
        email: dto.email.toLowerCase(),
        fullName: dto.fullName,
        phone: dto.phone,
        passwordHash,
      })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!user) throw new ConflictException('Email already registered');

    return this.buildSession(user.id, user.email);
  }

  async login(dto: LoginDTO): Promise<IAuthTokens> {
    const result = await this.db.transaction(async (tx) => {
      // Serialize password verification/session creation with password reset.
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.email, dto.email.toLowerCase()))
        .for('update');
      if (
        !user?.passwordHash ||
        !(await bcrypt.compare(dto.password, user.passwordHash))
      ) {
        throw new UnauthorizedException('Invalid email or password');
      }
      return {
        userId: user.id,
        tokens: await this.buildSession(user.id, user.email, tx),
      };
    });
    await this.notify(result.userId, NotificationTemplates.newSignIn());
    return result.tokens;
  }

  async loginSocial(identity: SocialIdentity): Promise<IAuthTokens> {
    const result = await this.db.transaction(async (tx) => {
      const identityMatch = and(
        eq(users.socialProvider, identity.provider),
        eq(users.socialSubject, identity.subject),
      );
      let [user] = await tx
        .select()
        .from(users)
        .where(identityMatch)
        .for('update');
      if (!user) {
        [user] = await tx
          .insert(users)
          .values({
            email: identity.email,
            emailVerified: identity.email !== null,
            fullName: identity.fullName,
            socialProvider: identity.provider,
            socialSubject: identity.subject,
          })
          .onConflictDoNothing()
          .returning();
        if (!user) {
          [user] = await tx
            .select()
            .from(users)
            .where(identityMatch)
            .for('update');
          if (!user) {
            throw new ConflictException(
              'An account already uses this email. Sign in with your original method.',
            );
          }
        }
      }
      return {
        userId: user.id,
        tokens: await this.buildSession(
          user.id,
          user.email,
          tx,
          identity.provider,
        ),
      };
    });
    await this.notify(result.userId, NotificationTemplates.newSignIn());
    return result.tokens;
  }

  async refresh(refreshTokenDTO: RefreshTokenDTO): Promise<IAuthTokens> {
    let payload: IRefreshPayload;
    const rawToken = refreshTokenDTO.refreshToken;

    try {
      payload = await this.jwt.verifyAsync<IRefreshPayload>(rawToken, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // The refresh signing key is distinct. Accept old refresh tokens without a
    // purpose during migration, but never a token with an incompatible purpose.
    if (
      !payload.jti ||
      !payload.sub ||
      (payload.purpose && payload.purpose !== 'refresh')
    ) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    return this.db.transaction(async (tx) => {
      // Password reset/change takes this same lock before revoking sessions.
      const [account] = await tx
        .select({
          id: users.id,
          email: users.email,
          socialProvider: users.socialProvider,
        })
        .from(users)
        .where(eq(users.id, payload.sub))
        .for('update');
      if (!account) throw new UnauthorizedException('Invalid refresh token');
      // DELETE RETURNING atomically claims this session. A concurrent request
      // waits, then sees no row. Any later failure rolls the consumption back.
      const [row] = await tx
        .delete(refreshTokens)
        .where(
          and(
            eq(refreshTokens.id, payload.jti),
            eq(refreshTokens.userId, payload.sub),
            gt(refreshTokens.expiresAt, new Date()),
          ),
        )
        .returning();
      if (!row || !(await bcrypt.compare(rawToken, row.tokenHash))) {
        throw new UnauthorizedException('Invalid refresh token');
      }
      return this.buildSession(
        account.id,
        account.email,
        tx,
        account.socialProvider,
      );
    });
  }

  async logout(refreshTokenDTO: RefreshTokenDTO): Promise<ISuccessResponse> {
    const rawToken = refreshTokenDTO.refreshToken;

    try {
      const payload = await this.jwt.verifyAsync<IRefreshPayload>(rawToken, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
      });
      await this.db
        .delete(refreshTokens)
        .where(eq(refreshTokens.id, payload.jti));
    } catch {
      // An invalid/expired token has nothing to revoke — logout still succeeds.
    }
    return { success: true };
  }

  async forgotPassword(email: string): Promise<IForgotPasswordResponse> {
    const isProd = this.configService.get('NODE_ENV') === 'production';
    if (isProd && !this.emailService.enabled) {
      throw new ServiceUnavailableException(
        'Password reset is temporarily unavailable',
      );
    }
    const [user] = await this.db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(
        and(
          eq(users.email, email.toLowerCase()),
          isNotNull(users.passwordHash),
        ),
      );

    let resetToken: string | undefined;
    if (user?.email) {
      resetToken = randomBytes(32).toString('hex');
      const tokenHash = createHash('sha256').update(resetToken).digest('hex');
      await this.db.transaction(async (tx) => {
        // Serialize issuance/reset for this account, including requests for
        // different challenges. Issuing a new link invalidates older links.
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, user.id))
          .for('update');
        await tx
          .delete(passwordResetTokens)
          .where(eq(passwordResetTokens.userId, user.id));
        await tx.insert(passwordResetTokens).values({
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        });
      });
      await this.emailService.sendPasswordReset(user.email, resetToken);
    }

    return {
      message:
        'If an account exists for that email, a password reset link has been sent.',
      // Dev only — production emails the token instead of returning it.
      ...(isProd ? {} : { resetToken }),
    };
  }

  async resetPassword(
    token: string,
    newPassword: string,
  ): Promise<ISuccessResponse> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const userId = await this.db.transaction(async (tx) => {
      const [challenge] = await tx
        .select()
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.tokenHash, tokenHash),
            gt(passwordResetTokens.expiresAt, new Date()),
          ),
        );
      if (!challenge)
        throw new UnauthorizedException('Invalid or expired reset token');
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, challenge.userId))
        .for('update');
      const [consumed] = await tx
        .delete(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.id, challenge.id),
            gt(passwordResetTokens.expiresAt, new Date()),
          ),
        )
        .returning();
      if (!consumed)
        throw new UnauthorizedException('Invalid or expired reset token');
      await tx
        .update(users)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(users.id, challenge.userId));
      await tx
        .delete(refreshTokens)
        .where(eq(refreshTokens.userId, challenge.userId));
      await tx
        .delete(passwordResetTokens)
        .where(eq(passwordResetTokens.userId, challenge.userId));
      return challenge.userId;
    });
    await this.notify(userId, NotificationTemplates.passwordChanged());
    return { success: true };
  }

  async profile(userId: string): Promise<IAuthUser> {
    const [user] = await this.db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        phone: users.phone,
        socialProvider: users.socialProvider,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    return user;
  }

  async updateProfile(
    userId: string,
    dto: UpdateProfileDTO,
  ): Promise<IAuthUser> {
    const changes: Partial<{ fullName: string; phone: string | null }> = {};
    if (dto.fullName !== undefined) changes.fullName = dto.fullName;
    if (dto.phone !== undefined) changes.phone = dto.phone || null;
    if (Object.keys(changes).length > 0) {
      await this.db.update(users).set(changes).where(eq(users.id, userId));
      await this.notify(userId, NotificationTemplates.profileUpdated());
    }
    return this.profile(userId);
  }

  /**
   * Signed-in password change. Verifies the current password, then revokes
   * every other session (same posture as reset-password) — the caller keeps
   * its access token until expiry and should re-login for a new refresh token.
   */
  async changePassword(
    userId: string,
    dto: ChangePasswordDTO,
  ): Promise<ISuccessResponse> {
    await this.db.transaction(async (tx) => {
      const [user] = await tx
        .select({ passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (!user) {
        throw new UnauthorizedException('User not found');
      }
      if (
        !user.passwordHash ||
        !(await bcrypt.compare(dto.currentPassword, user.passwordHash))
      ) {
        // 400, not 401: the bearer is valid — the user typed the wrong
        // password. A 401 here makes clients treat it as an expired session
        // (the mobile app refreshed, retried, and signed the user out).
        throw new BadRequestException('Incorrect current password');
      }
      if (dto.currentPassword === dto.newPassword) {
        throw new BadRequestException(
          'New password must differ from the current one',
        );
      }

      const passwordHash = await bcrypt.hash(dto.newPassword, 12);
      await tx
        .update(users)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(users.id, userId));
      await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
      await tx
        .delete(passwordResetTokens)
        .where(eq(passwordResetTokens.userId, userId));
    });
    await this.notify(userId, NotificationTemplates.passwordChanged());
    return { success: true };
  }

  async deleteAccount(
    userId: string,
    confirmation: string | SocialIdentity,
  ): Promise<ISuccessResponse> {
    await this.db.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (!user) throw new UnauthorizedException('User not found');
      if (typeof confirmation === 'string') {
        if (
          !user.passwordHash ||
          !(await bcrypt.compare(confirmation, user.passwordHash))
        ) {
          throw new BadRequestException('Incorrect password');
        }
      } else if (
        user.socialProvider !== confirmation.provider ||
        user.socialSubject !== confirmation.subject
      ) {
        throw new BadRequestException(
          'Confirm deletion with the same social account',
        );
      }
      await tx.delete(transactions).where(eq(transactions.userId, userId));
      await tx.delete(recurringRules).where(eq(recurringRules.userId, userId));
      await tx.delete(users).where(eq(users.id, userId));
    });

    return { success: true };
  }
}
