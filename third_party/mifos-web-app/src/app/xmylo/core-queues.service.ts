/**
 * Xmylo: customers waiting for activation and loans waiting for approval or payout, read from core banking itself.
 * The upstream console asks a separate "savings plugin" (/v2/prospects, /v2/onboarding, /v2/credit-applications) for
 * these. This bank does not run it, so those calls always failed.
 */
import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { HANDLE_HTTP_ERROR_LOCALLY } from 'app/core/http/error-handler.interceptor';

export interface CorePage<T> {
  totalFilteredRecords: number;
  pageItems: T[];
}
export interface PendingClient {
  id: number;
  accountNo?: string;
  displayName?: string;
  officeName?: string;
  status?: { id: number };
  timeline?: { submittedOnDate?: number[] };
}
export interface PendingLoan {
  id: number;
  accountNo?: string;
  clientId?: number;
  clientName?: string;
  clientOfficeId?: number;
  loanProductId?: number;
  loanProductName?: string;
  loanOfficerName?: string;
  principal?: number;
  approvedPrincipal?: number;
  status: { id: number };
  timeline?: { submittedOnDate?: number[]; approvedOnDate?: number[] };
}
export const AWAITING_APPROVAL = 100;
export const AWAITING_PAYOUT = 200;

@Injectable({ providedIn: 'root' })
export class CoreQueuesService {
  private http = inject(HttpClient);

  pendingClients(offset: number, limit: number): Observable<CorePage<PendingClient>> {
    return this.page<PendingClient>('/clients', { status: 'pending', offset, limit });
  }

  client(id: string): Observable<PendingClient> {
    return this.http.get<PendingClient>(`/clients/${id}`, { context: this.local() });
  }

  loans(status: number, offset: number, limit: number): Observable<CorePage<PendingLoan>> {
    return this.page<PendingLoan>('/loans', { status, offset, limit });
  }

  private page<T extends { id: number }>(
    path: string,
    query: Record<string, string | number>
  ): Observable<CorePage<T>> {
    const params = new HttpParams({ fromObject: { ...query, orderBy: 'id', sortOrder: 'ASC' } });
    return this.http.get<CorePage<T>>(path, { params, context: this.local() }).pipe(
      map((page) => {
        if (!Array.isArray(page?.pageItems) || !Number.isSafeInteger(page.totalFilteredRecords))
          throw new Error('Core banking sent an unexpected answer');
        return page;
      })
    );
  }

  /** The screens show their own message, so no pop-up as well. */
  private local(): HttpContext {
    return new HttpContext().set(HANDLE_HTTP_ERROR_LOCALLY, true);
  }
}
