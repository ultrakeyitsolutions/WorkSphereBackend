/**
 * Pure geometry helpers for location-based attendance (geofencing).
 * No database access here, so these are safe to unit test in isolation.
 */

/** Mean Earth radius in meters (IUGG). */
export const EARTH_RADIUS_METERS = 6_371_008.8;

export interface GeoPoint {
    latitude: number;
    longitude: number;
}

export interface GeofenceCircle extends GeoPoint {
    id: string;
    name: string;
    radiusMeters: number;
}

export interface GeofenceMatch {
    /** True when the point lies within at least one circle. */
    inside: boolean;
    /** The matched circle when inside, otherwise the nearest one. Null when no circles were given. */
    location: GeofenceCircle | null;
    /** Distance in meters from the point to `location`'s center (rounded to 0.1 m). */
    distanceMeters: number | null;
}

const toRadians = (deg: number): number => (deg * Math.PI) / 180;

export const isValidLatitude = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= -90 && value <= 90;

export const isValidLongitude = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= -180 && value <= 180;

export const isValidPoint = (point: unknown): point is GeoPoint =>
    !!point &&
    typeof point === 'object' &&
    isValidLatitude((point as any).latitude) &&
    isValidLongitude((point as any).longitude);

/**
 * Great-circle distance between two coordinates, in meters, using the Haversine formula.
 */
export const haversineDistanceMeters = (a: GeoPoint, b: GeoPoint): number => {
    const dLat = toRadians(b.latitude - a.latitude);
    const dLon = toRadians(b.longitude - a.longitude);
    const lat1 = toRadians(a.latitude);
    const lat2 = toRadians(b.latitude);

    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    // Clamp guards against floating point drift slightly above 1 for antipodal points.
    const c = 2 * Math.atan2(Math.sqrt(Math.min(1, h)), Math.sqrt(Math.max(0, 1 - h)));
    return EARTH_RADIUS_METERS * c;
};

/**
 * Checks a point against a set of circles. A point exactly on the boundary counts as inside.
 * When inside several circles, the one whose center is closest wins.
 */
export const matchGeofence = (point: GeoPoint, circles: GeofenceCircle[]): GeofenceMatch => {
    let best: { circle: GeofenceCircle; distance: number; inside: boolean } | null = null;

    for (const circle of circles) {
        const distance = haversineDistanceMeters(point, circle);
        const inside = distance <= circle.radiusMeters;
        if (
            !best ||
            (inside && !best.inside) ||
            (inside === best.inside && distance < best.distance)
        ) {
            best = { circle, distance, inside };
        }
    }

    if (!best) return { inside: false, location: null, distanceMeters: null };
    return {
        inside: best.inside,
        location: best.circle,
        distanceMeters: Math.round(best.distance * 10) / 10,
    };
};
