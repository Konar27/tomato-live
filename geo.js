// In-memory spatial grid for rider positions. A ping is O(1) and never touches disk.
// The interface (ping/position/nearby) maps directly to Redis GEOADD/GEOPOS/GEOSEARCH.
import { config } from './config.js';

const CELL = 0.01; // about 1.1 km of latitude
const riders = new Map();
const cells = new Map();
const cellKey = (x, y) => `${x}:${y}`;

export function distanceM(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function drop(id, key) {
  const set = cells.get(key);
  set?.delete(id);
  if (set && !set.size) cells.delete(key);
}

export function ping(id, { lat, lng }, now = Date.now()) {
  const prev = riders.get(id);
  const key = cellKey(Math.floor(lat / CELL), Math.floor(lng / CELL));
  if (prev && prev.key !== key) drop(id, prev.key);
  let speed = prev?.speed ?? 6;
  if (prev && now - prev.ts >= 1000) {
    const observed = Math.min(12, Math.max(3, distanceM(prev, { lat, lng }) / ((now - prev.ts) / 1000)));
    speed = 0.7 * speed + 0.3 * observed;
  }
  riders.set(id, { lat, lng, ts: now, key, speed });
  if (!cells.has(key)) cells.set(key, new Set());
  cells.get(key).add(id);
}

export function position(id, now = Date.now()) {
  const r = riders.get(id);
  return r && now - r.ts <= config.offlineAfterMs ? r : null;
}

export function sweepOffline(now = Date.now()) {
  for (const [id, r] of riders) {
    if (now - r.ts > config.offlineAfterMs) { drop(id, r.key); riders.delete(id); }
  }
}

export function nearby(center, radiusKm, now = Date.now()) {
  const dLat = Math.ceil(radiusKm / 111 / CELL);
  const dLng = Math.ceil(radiusKm / (111 * Math.max(0.1, Math.cos((center.lat * Math.PI) / 180))) / CELL);
  const cx = Math.floor(center.lat / CELL), cy = Math.floor(center.lng / CELL);
  const found = [];
  for (let x = cx - dLat; x <= cx + dLat; x++) {
    for (let y = cy - dLng; y <= cy + dLng; y++) {
      for (const id of cells.get(cellKey(x, y)) ?? []) {
        const r = position(id, now);
        if (!r) continue;
        const d = distanceM(center, r);
        if (d <= radiusKm * 1000) found.push({ id, distance: d });
      }
    }
  }
  return found.sort((a, b) => a.distance - b.distance);
}

export const onlineCount = () => riders.size;
