/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { HttpErrorResponse } from '@angular/common/http';
import { refusedAsExpired } from './token.interceptor';

describe('refusedAsExpired', () => {
  const now = 1_800_000_000_000;
  const token = (expiresInS: number) => `h.${btoa(JSON.stringify({ exp: now / 1000 + expiresInS }))}.s`;
  const failure = (status = 500, error: unknown = { status: 500, error: 'Internal Server Error', path: '/clients' }) =>
    new HttpErrorResponse({ status, error });

  it('recognises an expired token, whatever the request', () => {
    expect(refusedAsExpired(failure(), token(-300), now, 'GET')).toBe(true);
    expect(refusedAsExpired(failure(), token(-300), now, 'POST')).toBe(true);
  });

  it('never treats a failure as expiry when Fineract could have accepted the token', () => {
    expect(refusedAsExpired(failure(), token(120), now, 'POST')).toBe(false);
    expect(refusedAsExpired(failure(), token(-30), now, 'POST')).toBe(false);
  });

  it('leaves banking errors, other statuses and unreadable tokens alone', () => {
    expect(
      refusedAsExpired(
        failure(500, { developerMessage: 'x', error: 'Internal Server Error', path: '/x' }),
        token(-300),
        now,
        'POST'
      )
    ).toBe(false);
    expect(refusedAsExpired(failure(403), token(-300), now, 'GET')).toBe(false);
    expect(refusedAsExpired(failure(), 'nonsense', now, 'GET')).toBe(false);
  });

  it('retries a failed download but not a change whose answer cannot be read', () => {
    expect(refusedAsExpired(failure(500, new Blob(['{}'])), token(-300), now, 'GET')).toBe(true);
    expect(refusedAsExpired(failure(500, new Blob(['{}'])), token(-300), now, 'POST')).toBe(false);
  });
});
