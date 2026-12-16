export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
export const badRequest = (m, extra) => new HttpError(400, m, extra);
export const forbidden = (m = 'You do not have permission to do this') => new HttpError(403, m);
export const notFound = (m = 'Not found') => new HttpError(404, m);
export const conflict = (m) => new HttpError(409, m);

function fromPostgres(e) {
  if (e.code === '23505') return conflict(e.detail?.replace(/^Key \((.+?)\)=\((.*)\) already exists\.$/, '$1 "$2" is already in use') ?? 'Already exists');
  if (e.code === '23503') {
    return e.detail?.includes('is still referenced')
      ? conflict('This record is used elsewhere and cannot be deleted. Mark it inactive instead if possible.')
      : badRequest(e.detail?.replace(/^Key \((.+?)\)=\((.*)\) is not present.*$/, '$1 "$2" does not exist') ?? 'Linked record does not exist');
  }
  if (e.code === '23502') return badRequest(`${e.column} is required`);
  if (e.code === '23514') return badRequest(`Invalid value (${e.constraint})`);
  if (/^22/.test(e.code ?? '')) return badRequest('Invalid value: ' + e.message);
}

export function errorHandler(err, req, res, _next) {
  let e = err;
  if (err?.name === 'ZodError') {
    const fields = Object.fromEntries(err.issues.map((i) => [i.path.join('.') || '_', i.message]));
    const [f, m] = Object.entries(fields)[0];
    e = badRequest(f === '_' ? m : `${f}: ${m}`, { fields });
  } else if (err?.name === 'MulterError') {
    e = badRequest(err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (10 MB maximum)' : err.message);
  } else if (!(err instanceof HttpError)) {
    e = fromPostgres(err) ?? (err.status >= 400 && err.status < 500 ? new HttpError(err.status, err.message) : null);
  }
  if (!e) {
    console.error(`${req.method} ${req.path}`, err);
    e = new HttpError(500, 'Something went wrong on the server');
  }
  res.status(e.status).json({ error: e.message, ...e.extra });
}
