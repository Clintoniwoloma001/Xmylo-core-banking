/** Xmylo: the integration hub's staff endpoints (identity, compliance, payments, credit). */
import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpContext, HttpErrorResponse } from '@angular/common/http';
import { Observable, firstValueFrom } from 'rxjs';

import { HANDLE_HTTP_ERROR_LOCALLY } from 'app/core/http/error-handler.interceptor';
import { downloadBlob } from 'app/core/utils/file-download.utils';

export interface StaffAccess {
  user: string;
  roles: string[];
  compliance: boolean;
  complianceOfficer: boolean;
  payments: boolean;
  credit: boolean;
  creditCheck: boolean;
  creditOverride: boolean;
  scheduledReports: boolean;
  manageReports: boolean;
}

@Injectable({ providedIn: 'root' })
export class XmyloApiService {
  private http = inject(HttpClient);
  // A full address, so the console does not put the Fineract API path in front of it.
  private base = `${window.location.origin}/xmylo-hub/staff/`;
  private options = { context: new HttpContext().set(HANDLE_HTTP_ERROR_LOCALLY, true) };

  get<T = any>(path: string): Promise<T> {
    return this.run(this.http.get<T>(this.base + path, this.options));
  }

  post<T = any>(path: string, body: object = {}): Promise<T> {
    return this.run(this.http.post<T>(this.base + path, body, this.options));
  }

  /** Fetches a { fileName, csv } answer and saves it. The BOM makes Excel read ₦ and accents correctly. */
  async download(path: string): Promise<void> {
    const file = await this.get<{ fileName: string; csv: string }>(path);
    downloadBlob(
      new Blob(
        [
          '\ufeff',
          file.csv
        ],
        { type: 'text/csv;charset=utf-8' }
      ),
      file.fileName
    );
  }

  private async run<T>(call: Observable<T>): Promise<T> {
    try {
      return await firstValueFrom(call);
    } catch (e) {
      const error = e as HttpErrorResponse;
      if (error?.error?.error) throw new Error(error.error.error);
      throw new Error(
        error?.status === 401
          ? 'Your sign-in has expired. Sign in again.'
          : 'The checking service is not answering. Please try again shortly.'
      );
    }
  }
}
