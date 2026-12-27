import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { get, run } from './db.js';
import { fail, uid } from './util.js';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mac = (data) => createHmac('sha256', config.jwtSecret).update(data).digest('base64url');
const HEADER = b64({ alg: 'HS256', typ: 'JWT' });

export function sign(user, ttlSeconds = 7 * 86400) {
  const body = `${HEADER}.${b64({ sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) + ttlSeconds })}`;
  return `${body}.${mac(body)}`;
}

export function verify(token) {
  const [h, p, s] = String(token).split('.');
  const expected = Buffer.from(mac(`${h}.${p}`));
  const given = Buffer.from(s ?? '');
  if (h !== HEADER || given.length !== expected.length || !timingSafeEqual(given, expected)) fail(401, 'UNAUTHORIZED', 'Invalid token');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  if (claims.exp < Date.now() / 1000) fail(401, 'UNAUTHORIZED', 'Token expired');
  return { id: claims.sub, role: claims.role };
}

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
}
export const checkPassword = (password, stored) =>
  !!stored && timingSafeEqual(Buffer.from(hashPassword(password, stored.split(':')[0])), Buffer.from(stored));

export function createUser({ role, email = null, password = null, lat = null, lng = null, capacity = 2 }) {
  const id = uid({ customer: 'cus', restaurant: 'res', rider: 'rid', admin: 'adm' }[role]);
  run('INSERT INTO users (id, role, email, password, lat, lng, capacity) VALUES (?,?,?,?,?,?,?)',
    id, role, email, password && hashPassword(password), lat, lng, capacity);
  return { id, role, capacity };
}

export function seed() {
  for (const role of ['customer', 'restaurant', 'rider', 'admin']) {
    const email = `${role}@tomato.test`;
    if (get('SELECT 1 FROM users WHERE email = ?', email)) continue;
    createUser({ role, email, password: role === 'admin' ? config.adminPassword : config.seedPassword, lat: 22.5726, lng: 88.3639 });
  }
}
