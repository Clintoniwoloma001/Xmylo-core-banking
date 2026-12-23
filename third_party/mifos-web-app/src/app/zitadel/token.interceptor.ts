/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { Injectable, inject } from '@angular/core';
import { HttpEvent, HttpInterceptor, HttpHandler, HttpRequest, HttpErrorResponse } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { AuthService } from './auth.service';
import { environment } from '../../environments/environment';

/** Fineract accepts a token up to a minute after it expires. */
const CLOCK_SKEW_MS = 60_000;

/**
 * Xmylo: Fineract 1.12.1 answers an expired token with a bare 500 instead of a 401 (its translation library fails while
 * wording the refusal), so the session was never renewed and screens failed after a few minutes. It counts as a 401
 * only when the token was already past the time Fineract accepts when it was SENT: the request was then refused before
 * any banking code ran, so sending it again cannot repeat a payment.
 */
export function refusedAsExpired(error: unknown, token: string, sentAt: number, method: string): boolean {
  if (!(error instanceof HttpErrorResponse) || error.status !== 500) return false;
  let expires: number;
  try {
    expires = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000;
  } catch {
    return false;
  }
  if (!(sentAt > expires + CLOCK_SKEW_MS)) return false;
  const body = error.error;
  if (body instanceof Blob || body instanceof ArrayBuffer) return method === 'GET';
  return body?.error === 'Internal Server Error' && typeof body.path === 'string' && !body.developerMessage;
}

const asUnauthorized = (e: HttpErrorResponse) =>
  new HttpErrorResponse({
    status: 401,
    statusText: 'Unauthorized',
    url: e.url ?? undefined,
    headers: e.headers,
    error: e.error
  });

/**
 * Adds the OIDC bearer token and tenant header to requests.
 *
 * A 401 is not handled here: `ErrorHandlerInterceptor` refreshes the token once for all
 * requests of the session and sends the request again, or ends the session.
 */
@Injectable()
export class TokenInterceptor implements HttpInterceptor {
  private authService = inject(AuthService);

  public environment = environment;
  FINERACT_PLATFORM_TENANT_IDENTIFIER = environment.fineractPlatformTenantId;

  intercept(req: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
    const token = this.authService.getAccessToken();
    let headersConfig: { [key: string]: string } = {
      'Fineract-Platform-TenantId': this.FINERACT_PLATFORM_TENANT_IDENTIFIER,
      'Content-Type': req.headers.get('Content-Type') || 'application/json'
    };
    const publicEndpoints = [
      '/auth/test',
      '/health'
    ];
    const isPublicEndpoint = publicEndpoints.some((url) => req.url.includes(url));

    if (token && !isPublicEndpoint) {
      headersConfig['Authorization'] = `Bearer ${token}`;
    }

    const sentAt = Date.now();
    return next
      .handle(req.clone({ setHeaders: headersConfig }))
      .pipe(
        catchError((error) =>
          throwError(() =>
            headersConfig['Authorization'] && refusedAsExpired(error, token, sentAt, req.method)
              ? asUnauthorized(error)
              : error
          )
        )
      );
  }
}
