import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { corsOriginOption } from '#shared';
import { requireAuth } from './middleware/auth.js';
import { errorHandler, notFound } from './middleware/errors.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import conversationRoutes from './routes/conversations.js';
import groupCallRoutes from './routes/groupCalls.js';
import adminRoutes from './routes/admin.js';
import inviteRoutes, { invitePage } from './routes/invites.js';
import deviceRoutes from './routes/devices.js';
import mlsRoutes from './routes/mls.js';
import statusRoutes from './routes/status.js';
import supportRoutes from './routes/support.js';
import linkRoutes, { assetLinks, chatLinkPage } from './routes/chatLinks.js';
import { revokePage } from './routes/revokePage.js';
import messageRoutes from './routes/messages.js';
import iceRoutes, { turnProvider } from './routes/iceServers.js';
import uploadRoutes, { serveStoredFile, serveUploads } from './routes/uploads.js';
import walletRoutes, { legalRouter, mpesaInternalRouter } from './routes/wallet.js';
import groupFinanceRoutes from './routes/groupFinance.js';

export function createApp() {
  console.log(
    turnProvider()
      ? `[api] calls: TURN relay via ${turnProvider()}`
      : '[api] calls: no TURN relay set (see src/routes/iceServers.js); calls on mobile data may not connect'
  );
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  // Images/audio are loaded cross-origin by the web and Capacitor apps.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: corsOriginOption() }));
  app.use(express.json({ limit: '1mb' })); // long messages (up to 65,536 characters)

  app.get('/health', (_req, res) => res.json({ ok: true, service: 'api' }));
  app.use('/uploads', serveUploads);
  app.get('/files/:id/:name', serveStoredFile);
  app.get('/join/:code', invitePage);
  app.get('/chat/:who', chatLinkPage); // "chat with me" links
  app.get('/.well-known/assetlinks.json', assetLinks); // Android opens those links in the app
  app.get('/devices/revoke/:token', revokePage);
  app.post('/devices/revoke/:token', revokePage);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/users', requireAuth, userRoutes);
  app.use('/api/conversations', requireAuth, groupCallRoutes);
  app.use('/api/conversations', requireAuth, conversationRoutes);
  app.use('/api/messages', requireAuth, messageRoutes);
  app.use('/api/admin', requireAuth, adminRoutes);
  app.use('/api/invites', requireAuth, inviteRoutes);
  app.use('/api/devices', requireAuth, deviceRoutes);
  app.use('/api/mls', requireAuth, mlsRoutes);
  app.use('/api/status', requireAuth, statusRoutes);
  app.use('/api/support', requireAuth, supportRoutes);
  app.use('/api/links', requireAuth, linkRoutes);
  app.use('/api/calls', requireAuth, iceRoutes);
  app.use('/api/wallet', requireAuth, walletRoutes);
  app.use('/api/group-finance', requireAuth, groupFinanceRoutes);
  app.use('/api/legal', legalRouter); // (public: read before signing up for payments)
  app.use('/api/internal', mpesaInternalRouter); // the M-Pesa server (shared secret)

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
