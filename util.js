import { randomUUID } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status; this.code = code;
  }
}
export const fail = (status, code, message) => { throw new ApiError(status, code, message); };
export const uid = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
export const invalid = (message) => fail(400, 'VALIDATION_ERROR', message);

export function str(v, name, max = 200) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) invalid(`${name} must be a non-empty string (max ${max})`);
  return v.trim();
}
export function num(v, name, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) invalid(`${name} must be a number from ${min} to ${max}`);
  return v;
}
export function point(v, name = 'location') {
  if (!v || typeof v !== 'object') invalid(`${name} must be {lat, lng}`);
  return { lat: num(v.lat ?? v.latitude, `${name}.lat`, -90, 90), lng: num(v.lng ?? v.longitude, `${name}.lng`, -180, 180) };
}
