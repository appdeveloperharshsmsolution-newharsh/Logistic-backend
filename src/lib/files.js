import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

export const filePath = (storedName) => path.join(config.uploadDir, storedName);
export const unlink = (storedName) => fs.unlink(filePath(storedName)).catch((e) => e.code !== 'ENOENT' && console.error('Could not delete file:', e.message));

/** Deletes the document rows now; call the returned function after commit to delete the files. */
export async function removeDocuments(c, entityType, entityId) {
  const { rows } = await c.query('DELETE FROM documents WHERE entity_type = $1 AND entity_id = $2 RETURNING stored_name', [entityType, entityId]);
  return () => Promise.all(rows.map((d) => unlink(d.stored_name)));
}
