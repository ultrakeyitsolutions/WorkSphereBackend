import { describe, expect, it } from 'vitest';
import {
    haversineDistanceMeters,
    isValidPoint,
    matchGeofence,
    GeofenceCircle,
} from '../src/modules/attendance/geofence/geo.utils';

// Pure math: no database, no environment.

describe('haversineDistanceMeters', () => {
    it('is zero for the same point', () => {
        const p = { latitude: 17.385, longitude: 78.4867 };
        expect(haversineDistanceMeters(p, p)).toBe(0);
    });

    it('matches one degree of latitude (~111.2 km)', () => {
        const d = haversineDistanceMeters({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 });
        expect(d).toBeGreaterThan(111_150);
        expect(d).toBeLessThan(111_250);
    });

    it('matches a known city distance (London to Paris ~343.5 km)', () => {
        const london = { latitude: 51.5074, longitude: -0.1278 };
        const paris = { latitude: 48.8566, longitude: 2.3522 };
        const d = haversineDistanceMeters(london, paris);
        expect(d / 1000).toBeGreaterThan(342);
        expect(d / 1000).toBeLessThan(345);
    });

    it('is symmetric', () => {
        const a = { latitude: 12.9716, longitude: 77.5946 };
        const b = { latitude: 13.0827, longitude: 80.2707 };
        expect(haversineDistanceMeters(a, b)).toBeCloseTo(haversineDistanceMeters(b, a), 6);
    });

    it('handles the antimeridian', () => {
        const d = haversineDistanceMeters({ latitude: 0, longitude: 179.9999 }, { latitude: 0, longitude: -179.9999 });
        expect(d).toBeLessThan(30);
    });

    it('handles antipodal points without NaN', () => {
        const d = haversineDistanceMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 180 });
        expect(Number.isNaN(d)).toBe(false);
        expect(d).toBeGreaterThan(20_000_000);
    });
});

describe('isValidPoint', () => {
    it('accepts valid coordinates', () => {
        expect(isValidPoint({ latitude: -90, longitude: 180 })).toBe(true);
    });
    it.each([
        [null],
        [{}],
        [{ latitude: 91, longitude: 0 }],
        [{ latitude: 0, longitude: -181 }],
        [{ latitude: NaN, longitude: 0 }],
        [{ latitude: '17', longitude: '78' }],
    ])('rejects %j', (p) => {
        expect(isValidPoint(p)).toBe(false);
    });
});

describe('matchGeofence', () => {
    // ~0.0009 degrees latitude ≈ 100 m.
    const office: GeofenceCircle = { id: 'a', name: 'HQ', latitude: 17.385, longitude: 78.4867, radiusMeters: 100 };
    const branch: GeofenceCircle = { id: 'b', name: 'Branch', latitude: 17.4, longitude: 78.5, radiusMeters: 200 };

    it('returns no match for an empty list', () => {
        expect(matchGeofence({ latitude: 0, longitude: 0 }, [])).toEqual({
            inside: false,
            location: null,
            distanceMeters: null,
        });
    });

    it('is inside at the center', () => {
        const m = matchGeofence({ latitude: office.latitude, longitude: office.longitude }, [office]);
        expect(m.inside).toBe(true);
        expect(m.location?.id).toBe('a');
        expect(m.distanceMeters).toBe(0);
    });

    it('is inside just within the radius and outside just beyond it', () => {
        const near = matchGeofence({ latitude: office.latitude + 0.00085, longitude: office.longitude }, [office]);
        expect(near.inside).toBe(true);
        const far = matchGeofence({ latitude: office.latitude + 0.001, longitude: office.longitude }, [office]);
        expect(far.inside).toBe(false);
        expect(far.location?.id).toBe('a');
        expect(far.distanceMeters).toBeGreaterThan(100);
    });

    it('counts a point on the boundary as inside', () => {
        const point = { latitude: office.latitude + 0.0009, longitude: office.longitude };
        const exact = haversineDistanceMeters(point, office);
        const m = matchGeofence(point, [{ ...office, radiusMeters: exact }]);
        expect(m.inside).toBe(true);
    });

    it('prefers a containing location over a nearer non-containing one', () => {
        const tiny: GeofenceCircle = { id: 't', name: 'Tiny', latitude: 17.385, longitude: 78.4867, radiusMeters: 10 };
        const big: GeofenceCircle = { id: 'g', name: 'Big', latitude: 17.386, longitude: 78.4867, radiusMeters: 500 };
        // 50 m north of Tiny's center: outside Tiny, inside Big.
        const m = matchGeofence({ latitude: 17.38545, longitude: 78.4867 }, [tiny, big]);
        expect(m.inside).toBe(true);
        expect(m.location?.id).toBe('g');
    });

    it('reports the nearest location when outside all of them', () => {
        const m = matchGeofence({ latitude: 17.39, longitude: 78.49 }, [office, branch]);
        expect(m.inside).toBe(false);
        expect(m.location?.id).toBe('a');
    });
});
