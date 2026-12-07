import type { Coordinates } from '../types';

const EARTH_RADIUS_M = 6371000;
const WALK_SPEED_M_PER_MIN = 5000 / 60; // ~5 km/h

/** Haversine distance between two points in meters */
export function haversineDistance(p1: Coordinates, p2: Coordinates): number {
  const lat1 = (p1.lat * Math.PI) / 180;
  const lat2 = (p2.lat * Math.PI) / 180;
  const deltaLat = ((p2.lat - p1.lat) * Math.PI) / 180;
  const deltaLng = ((p2.lng - p1.lng) * Math.PI) / 180;

  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) * Math.sin(deltaLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_M * c;
}

function usesImperialUnits(): boolean {
  const lang = typeof navigator !== 'undefined' ? navigator.language : '';
  return /^en-(US|LR|MM)$/i.test(lang);
}

/** Human-readable distance: imperial for US locales, metric elsewhere */
export function formatDistance(meters: number): string {
  if (usesImperialUnits()) {
    const miles = meters / 1609.344;
    if (miles < 0.1) {
      const feet = Math.round((meters * 3.28084) / 10) * 10;
      return `${feet} ft`;
    }
    return `${miles.toFixed(1)} mi`;
  }
  if (meters < 1000) {
    return `${Math.round(meters / 5) * 5} m`;
  }
  return `${(meters / 1000).toFixed(1)} km`;
}

/** Rough walking time in minutes (at least 1) */
export function estimateWalkMinutes(meters: number): number {
  return Math.max(1, Math.round(meters / WALK_SPEED_M_PER_MIN));
}
