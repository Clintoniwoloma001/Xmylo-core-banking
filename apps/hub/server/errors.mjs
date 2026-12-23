/** A problem the caller can fix or should be told about, with an HTTP status and a stable code. */
export class ClientError extends Error {
  constructor(status, message, { code = null, field = null, extra = {} } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
    this.extra = extra;
  }
}
export const invalid = (message, field = null, code = 'INVALID') => new ClientError(400, message, { field, code });
