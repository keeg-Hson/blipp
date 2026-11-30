import { jwtVerify, type JWTVerifyGetKey } from 'jose';
import { HttpError, type Principal } from './api.js';

export function authenticateWith(options: {
  issuer: string; audience: string; keys: JWTVerifyGetKey; moderators: ReadonlySet<string>;
}) {
  return async (authorization: string | undefined): Promise<Principal> => {
    const match = authorization?.match(/^Bearer ([^ ]+)$/i);
    if (!match?.[1]) throw new HttpError(401, 'Authentication required');
    try {
      const { payload } = await jwtVerify(match[1], options.keys, {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: ['RS256', 'ES256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (!payload.sub || payload.sub.length > 255) throw new Error('Invalid identity');
      return { user: payload.sub, moderator: options.moderators.has(payload.sub) };
    } catch {
      throw new HttpError(401, 'Invalid credentials');
    }
  };
}
