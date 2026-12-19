import { Request, Response } from 'express';
import mongoose from 'mongoose';

const DB_STATES: Record<number, string> = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };

/**
 * GET /health and /api/health — for uptime monitors (Better Stack) and load balancers.
 * Fast: no auth, no queries (reads the driver's connection state only).
 * Always 200 while the process is up, so a short MongoDB blip doesn't make a load
 * balancer pull every server; monitors check `"database":"connected"` in the body.
 * No environment, version or host details: they only help an attacker.
 */
export const healthHandler = (_req: Request, res: Response) => {
    const database = DB_STATES[mongoose.connection.readyState] || 'unknown';
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
        success: true,
        message: 'WorkSphere API is running',
        status: database === 'connected' ? 'ok' : 'degraded',
        uptime: Math.round(process.uptime()),
        database,
    });
};
