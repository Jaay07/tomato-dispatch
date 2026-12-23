import type { Config } from './config.js';
import type { Db } from './db.js';
import { boundingBox, geohashEncode } from './geo.js';

export interface RiderCandidate {
  rider_id: string;
  name: string;
  capacity: number;
  lat: number;
  lng: number;
  updated_at: number;
  last_seen_at: number;
}

/**
 * SQLite-backed geospatial location store.
 *
 * Each ping is one primary-key UPSERT of the rider's current position plus one
 * indexed update of last_seen_at. There is no growing history table, so writes
 * are O(1) in the number of pings. Nearest-rider queries first filter by a
 * lat/lng bounding box using idx_rider_locations_lat_lng, then callers rank the
 * small candidate set with haversine distance. The same row also carries an
 * indexed geohash for prefix-bucket queries when the store is sharded.
 */
export class SqliteLocationStore {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
  ) {}

  ping(riderId: string, lat: number, lng: number, now = Date.now()): boolean {
    const rider = this.db.prepare('SELECT id FROM riders WHERE id = ?').get(riderId) as { id: string } | undefined;
    if (!rider) return false;
    const geohash = geohashEncode(lat, lng);
    this.db
      .prepare(
        `INSERT INTO rider_locations (rider_id, lat, lng, geohash, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(rider_id) DO UPDATE SET
           lat = excluded.lat, lng = excluded.lng, geohash = excluded.geohash, updated_at = excluded.updated_at`,
      )
      .run(riderId, lat, lng, geohash, now);
    this.db.prepare("UPDATE riders SET status = 'online', last_seen_at = ? WHERE id = ?").run(now, riderId);
    return true;
  }

  getLocation(riderId: string): { lat: number; lng: number; geohash: string; updated_at: number } | null {
    const row = this.db.prepare('SELECT lat, lng, geohash, updated_at FROM rider_locations WHERE rider_id = ?').get(riderId) as
      | { lat: number; lng: number; geohash: string; updated_at: number }
      | undefined;
    if (!row) return null;
    return { lat: Number(row.lat), lng: Number(row.lng), geohash: row.geohash, updated_at: Number(row.updated_at) };
  }

  /** Online riders whose latest ping falls inside the bounding box of radiusM. */
  findOnlineRidersWithin(lat: number, lng: number, radiusM: number, onlineSince: number): RiderCandidate[] {
    const box = boundingBox(lat, lng, radiusM);
    const rows = this.db
      .prepare(
        `SELECT r.id AS rider_id, r.name, r.capacity, l.lat, l.lng, l.updated_at, r.last_seen_at
         FROM rider_locations l
         JOIN riders r ON r.id = l.rider_id
         WHERE r.status = 'online'
           AND r.last_seen_at IS NOT NULL
           AND r.last_seen_at >= ?
           AND l.lat BETWEEN ? AND ?
           AND l.lng BETWEEN ? AND ?`,
      )
      .all(onlineSince, box.minLat, box.maxLat, box.minLng, box.maxLng) as unknown as RiderCandidate[];
    return rows.map((row) => ({
      rider_id: row.rider_id,
      name: row.name,
      capacity: Number(row.capacity),
      lat: Number(row.lat),
      lng: Number(row.lng),
      updated_at: Number(row.updated_at),
      last_seen_at: Number(row.last_seen_at),
    }));
  }

  /** Mark online riders silent for offlineMs as offline. Returns their ids. */
  sweepOffline(now: number): string[] {
    const cutoff = now - this.config.riderOfflineMs;
    const stale = this.db
      .prepare("SELECT id FROM riders WHERE status = 'online' AND (last_seen_at IS NULL OR last_seen_at <= ?)")
      .all(cutoff) as Array<{ id: string }>;
    if (stale.length === 0) return [];
    const update = this.db.prepare("UPDATE riders SET status = 'offline' WHERE id = ? AND status = 'online'");
    const ids: string[] = [];
    for (const row of stale) {
      const result = update.run(row.id);
      if (Number(result.changes) > 0) ids.push(row.id);
    }
    return ids;
  }
}
