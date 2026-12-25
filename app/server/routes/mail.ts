// Outgoing mail (administrators) and the reminder settings of each user.
import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { authenticateToken, isAdminUser } from '../auth.js';
import { logAudit } from '../audit.js';
import { isAddress, MailError } from '../mail/mailer.js';
import {
  mailNotice, mailState, reminderTickNow, retryReminders, saveMailSettings, saveUserReminders, testMailSettings, userReminders,
} from '../mail/reminders.js';

export const mailRouter = Router();

const adminOnly = (req: Request, res: Response, next: NextFunction) => {
  if (!isAdminUser(req.user.userId)) return res.status(403).json({ error: 'Permission denied' });
  next();
};

const mail = (handler: (req: Request, res: Response) => unknown): RequestHandler => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err instanceof MailError) return res.status(400).json({ error: err.message });
    console.error('mail:', (err as Error).message);
    res.status(500).json({ error: 'Der Mailversand ist auf einen unerwarteten Fehler gelaufen.' });
  }
};

const audit = (req: Request, action: string, details?: string) =>
  logAudit({ userId: req.user?.userId, username: req.user?.username, action, details });

mailRouter.get('/api/mail', authenticateToken, adminOnly, mail((_req, res) => { res.json(mailState()); }));

mailRouter.put('/api/mail', authenticateToken, adminOnly, mail(async (req, res) => {
  saveMailSettings(req.body);
  audit(req, 'mail.settings.update', req.body.enabled === true ? `enabled, ${req.body.time}` : 'disabled');
  // After failures the corrected values are tried at once, so the answer shows whether they work.
  await reminderTickNow();
  res.json(mailState());
}));

mailRouter.post('/api/mail/test', authenticateToken, adminOnly, mail(async (req, res) => {
  const to = typeof req.body.to === 'string' ? req.body.to.trim() : mailState().to;
  if (!isAddress(to)) throw new MailError('Bitte eine gültige Zieladresse eingeben, dorthin geht auch die Testmail.');
  await testMailSettings(req.body, to);
  audit(req, 'mail.test', to);
  res.json({ success: true, to });
}));

mailRouter.post('/api/mail/retry', authenticateToken, adminOnly, mail(async (req, res) => {
  retryReminders();
  audit(req, 'mail.retry');
  await reminderTickNow();
  res.json(mailState());
}));

mailRouter.get('/api/mail/notice', authenticateToken, mail((req, res) => {
  res.json({ notice: mailNotice(req.user.userId, isAdminUser(req.user.userId)) });
}));

mailRouter.get('/api/user/reminders', authenticateToken, mail((req, res) => { res.json(userReminders(req.user.userId)); }));

mailRouter.put('/api/user/reminders', authenticateToken, mail((req, res) => {
  saveUserReminders(req.user.userId, req.body);
  const saved = userReminders(req.user.userId);
  audit(req, 'user.reminders.update', saved.enabled ? `enabled, ${saved.email}` : 'disabled');
  res.json(saved);
}));
