export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

export function haversineMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = (bLat - aLat) * DEG_TO_RAD;
  const dLng = (bLng - aLng) * DEG_TO_RAD;
  const lat1 = aLat * DEG_TO_RAD;
  const lat2 = bLat * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface BoundingBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export function boundingBox(lat: number, lng: number, radiusM: number): BoundingBox {
  const dLat = (radiusM / EARTH_RADIUS_M) * RAD_TO_DEG;
  const cosLat = Math.max(0.01, Math.cos(lat * DEG_TO_RAD));
  const dLng = (radiusM / (EARTH_RADIUS_M * cosLat)) * RAD_TO_DEG;
  const minLat = lat - dLat;
  const maxLat = lat + dLat;
  const crossesAntimeridian = dLng >= 180;
  return {
    minLat: minLat < -90 ? -90 : minLat,
    maxLat: maxLat > 90 ? 90 : maxLat,
    minLng: crossesAntimeridian ? -180 : lng - dLng,
    maxLng: crossesAntimeridian ? 180 : lng + dLng,
  };
}

/**
 * Standard geohash encoding. It is stored beside each rider location and
 * indexed, so a future sharded store can bucket queries by cell prefix.
 */
export function geohashEncode(lat: number, lng: number, precision = 7): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isLng = true;
  let bit = 0;
  let ch = 0;
  let hash = '';
  while (hash.length < precision) {
    if (isLng) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = (ch << 1) + 1;
        lngMin = mid;
      } else {
        ch = ch << 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) + 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    isLng = !isLng;
    bit += 1;
    if (bit === 5) {
      hash += GEOHASH_ALPHABET[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

export function offsetPoint(lat: number, lng: number, northM: number, eastM: number): LatLng {
  const dLat = (northM / EARTH_RADIUS_M) * RAD_TO_DEG;
  const cosLat = Math.max(0.01, Math.cos(lat * DEG_TO_RAD));
  const dLng = (eastM / (EARTH_RADIUS_M * cosLat)) * RAD_TO_DEG;
  return {
    lat: Math.max(-90, Math.min(90, lat + dLat)),
    lng: Math.max(-180, Math.min(180, lng + dLng)),
  };
}

export interface EtaInput {
  status: string;
  riderLat: number | null | undefined;
  riderLng: number | null | undefined;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  speedMps: number;
  pickupBufferS: number;
}

/**
 * Customer-facing ETA in seconds.
 * READY: rider -> restaurant -> customer, plus a pickup buffer.
 * PICKED_UP: rider -> customer only.
 * DELIVERED: zero. Other states: unknown (null) because no rider is assigned.
 */
export function computeEtaSeconds(input: EtaInput): number | null {
  if (input.status === 'DELIVERED') return 0;
  if (input.riderLat === null || input.riderLat === undefined || input.riderLng === null || input.riderLng === undefined) {
    return null;
  }
  if (input.status === 'READY') {
    const toPickup = haversineMeters(input.riderLat, input.riderLng, input.pickupLat, input.pickupLng);
    const toCustomer = haversineMeters(input.pickupLat, input.pickupLng, input.dropoffLat, input.dropoffLng);
    const travelSeconds = (toPickup + toCustomer) / input.speedMps;
    return Math.max(60, Math.round(travelSeconds + input.pickupBufferS));
  }
  if (input.status === 'PICKED_UP') {
    const toCustomer = haversineMeters(input.riderLat, input.riderLng, input.dropoffLat, input.dropoffLng);
    return Math.max(30, Math.round(toCustomer / input.speedMps));
  }
  return null;
}

/** Deterministic small offsets around a center point, kept inside ~350 m. */
export function offsetAround(center: LatLng, index: number, spreadM = 350): LatLng {
  const goldenAngle = 2.399963229728653;
  const angle = index * goldenAngle;
  const radius = 25 + ((index * 53) % Math.max(1, spreadM));
  return offsetPoint(center.lat, center.lng, Math.cos(angle) * radius, Math.sin(angle) * radius);
}
