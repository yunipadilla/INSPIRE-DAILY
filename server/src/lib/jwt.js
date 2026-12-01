import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export function signToken(user, expiresIn = env.jwtExpiresIn) {
  return jwt.sign({ sub: user.id, appRole: user.app_role }, env.jwtSecret, {
    expiresIn,
  });
}

export function verifyToken(token) {
  return jwt.verify(token, env.jwtSecret);
}
