/** A problem to tell the customer about, with the HTTP status to answer. */
export class ClientError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
