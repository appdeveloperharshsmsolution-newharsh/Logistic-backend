import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config.js';
import { pool } from './db.js';
import { requireAuth } from './middleware/auth.js';
import { errorHandler, notFound } from './lib/errors.js';
import { auth } from './routes/auth.js';
import { drivers, expenses, fuel, routes, vehicles } from './routes/fleet.js';
import { dispatches, tracking, trips } from './routes/operations.js';
import { maintenance } from './routes/maintenance.js';
import { invoices, payments } from './routes/finance.js';
import { notifications, roles, settings, users } from './routes/admin.js';
import { dashboard, reports } from './routes/reports.js';
import { documents } from './routes/documents.js';
import { mobile } from './routes/app.js';
import { customers, payouts, shipments } from './routes/shipments.js';

export const app = express();
app.set('trust proxy', config.trustProxy);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } })); // lets the admin panel show uploaded images
// The mobile app sends a bearer token, never cookies, so any origin may call its API (Expo web runs on its own port).
app.use('/api/app', cors(), express.json({ limit: '100kb' }), mobile);
app.use(cors({ origin: config.frontendUrls, credentials: true }));
app.use(express.json({ limit: '1mb' }));

const api = express.Router();
api.get('/health', async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok' });
});
api.use('/auth', auth);
api.use(requireAuth); // everything below needs a signed-in user
api.use('/dashboard', dashboard);
api.use('/vehicles', vehicles);
api.use('/drivers', drivers);
api.use('/routes', routes);
api.use('/trips', trips);
api.use('/dispatch', dispatches);
api.use('/tracking', tracking);
api.use('/fuel', fuel);
api.use('/maintenance', maintenance);
api.use('/expenses', expenses);
api.use('/invoices', invoices);
api.use('/payments', payments);
api.use('/reports', reports);
api.use('/notifications', notifications);
api.use('/users', users);
api.use('/roles', roles);
api.use('/settings', settings);
api.use('/documents', documents);
api.use('/shipments', shipments);
api.use('/customers', customers);
api.use('/payouts', payouts);

app.use('/api', api);
app.use((req) => { throw notFound(`No such endpoint: ${req.method} ${req.path}`); });
app.use(errorHandler);
