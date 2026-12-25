// Shared Express typings for the LiVault server.
//
// `authenticateToken` (server/auth.ts) puts the JWT payload on `req.user`,
// `authenticateDevice` (server/sync/devices.ts) puts the resolved device row
// on `req.device`. Declaring them once here lets handlers be typed with the
// real express.Request instead of `any`.
import 'express-serve-static-core';

declare module 'express-serve-static-core' {
  interface Request {
    /** JWT payload set by authenticateToken (POST /api/auth/login signs it). */
    user?: { userId: number; username: string; isAdmin: number };
    /** Device identity set by authenticateDevice (sync API). */
    device?: { deviceId: number; userId: number; name: string };
  }
}
