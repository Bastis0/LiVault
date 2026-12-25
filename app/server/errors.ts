import type { Response } from 'express';
import { SyncError } from './sync/devices.js';

// Maps SyncError (licensing/shares business errors) to status + message;
// anything else is logged and answered with a generic 500.
export const sendError = (res: Response, err: unknown) => {
  if (err instanceof SyncError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('License API error:', (err as Error)?.message || err);
  res.status(500).json({ error: 'Internal error: ' + ((err as Error)?.message || String(err)) });
};
