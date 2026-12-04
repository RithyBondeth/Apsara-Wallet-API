import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { IAuthUser, IJwtPayload } from '../../../common/interfaces/jwt-payload';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(configService: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
    });
  }

  validate(payload: IJwtPayload): IAuthUser {
    if (
      payload.purpose !== 'access' ||
      typeof payload.sub !== 'string' ||
      (typeof payload.email !== 'string' && payload.email !== null)
    ) {
      throw new UnauthorizedException('Invalid access token');
    }
    return { id: payload.sub, email: payload.email };
  }
}
