import { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import multer from 'multer';
import { config } from '../config.js';
import { insert, one, pool, rows } from '../db.js';
import { allowed, assertCan } from '../middleware/auth.js';
import { find } from '../lib/crud.js';
import { filePath, unlink } from '../lib/files.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { oneOf, parse, str, z } from '../lib/validate.js';

fs.mkdirSync(config.uploadDir, { recursive: true });

// SVG is left out on purpose: it can carry scripts.
const TYPES = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
const SIGNATURES = { 'application/pdf': /^%PDF/, 'image/png': /^\x89PNG/, 'image/jpeg': /^\xff\xd8\xff/, 'image/webp': /^RIFF[^]{4}WEBP/ };
const MODULE = {
  vehicles: 'Vehicles', drivers: 'Drivers', trips: 'Trips', fuel_records: 'Fuel', maintenance: 'Maintenance',
  expenses: 'Expenses', invoices: 'Invoices', users: 'Users', company: 'Settings',
};
const target = z.object({ entityType: oneOf(...Object.keys(MODULE)), entityId: str() });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (TYPES[file.mimetype] ? cb(null, true) : cb(badRequest('Only PDF, PNG, JPG and WEBP files are allowed'))),
}).single('file');

function assertAccess(user, { entityType, entityId }, write) {
  if (entityType === 'users' && entityId === user.id) return; // own photo
  if (entityType === 'company' && !write) return; // logo
  const module = MODULE[entityType];
  if (!write) assertCan(user, module, 'view');
  else if (!allowed(user, module, 'edit') && !allowed(user, module, 'create')) throw forbidden();
}

export const documents = Router();
documents.get('/', async (req, res) => {
  const t = parse(target, req.query);
  assertAccess(req.user, t, false);
  res.json({ data: await rows(pool, 'SELECT id, kind, file_name, mime_type, size_bytes, created_at FROM documents WHERE entity_type = $1 AND entity_id = $2 ORDER BY created_at DESC', [t.entityType, t.entityId]) });
});
documents.post('/', upload, async (req, res) => {
  if (!req.file) throw badRequest('Attach a file in the "file" field');
  const t = parse(target.extend({ kind: str(40) }), req.body);
  assertAccess(req.user, t, true);
  if (!SIGNATURES[req.file.mimetype].test(req.file.buffer.subarray(0, 16).toString('latin1'))) throw badRequest('The file content does not match its type');
  if (t.entityType === 'company') t.entityId = 'company';
  else await find(pool, t.entityType, t.entityId);

  const storedName = crypto.randomUUID() + TYPES[req.file.mimetype];
  await fs.promises.writeFile(filePath(storedName), req.file.buffer);
  try {
    const { storedName: _s, uploadedBy: _u, ...doc } = await insert(pool, 'documents', {
      ...t, storedName, fileName: Buffer.from(req.file.originalname, 'latin1').toString('utf8').slice(0, 200),
      mimeType: req.file.mimetype, sizeBytes: req.file.size, uploadedBy: req.user.id,
    });
    res.status(201).json(doc);
  } catch (e) {
    await unlink(storedName);
    throw e;
  }
});

async function load(req, write) {
  const doc = await one(pool, 'SELECT * FROM documents WHERE id = $1', [z.uuid().parse(req.params.id)]);
  if (!doc) throw notFound('Document not found');
  assertAccess(req.user, doc, write);
  return doc;
}
documents.get('/:id/file', async (req, res) => {
  const doc = await load(req, false);
  res.type(doc.mimeType).set('Cache-Control', 'private, max-age=3600');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`);
  res.sendFile(doc.storedName, { root: config.uploadDir });
});
documents.delete('/:id', async (req, res) => {
  const doc = await load(req, true);
  await pool.query('DELETE FROM documents WHERE id = $1', [doc.id]);
  await unlink(doc.storedName);
  res.status(204).end();
});
