/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { Injectable, inject } from '@angular/core';
import { Observable, catchError, defer, map, of, timeout } from 'rxjs';
import { TasksService } from 'app/tasks/tasks.service';
import { LoansService } from 'app/loans/loans.service';
import { AWAITING_APPROVAL, AWAITING_PAYOUT, CoreQueuesService, PendingLoan } from 'app/xmylo/core-queues.service';
import { environment } from 'environments/environment';
import { SystemService } from 'app/system/system.service';
import { AuthenticationService } from 'app/core/authentication/authentication.service';
import { SettingsService } from 'app/settings/settings.service';
import { EnrollmentCase, PendingProspect } from 'app/tasks/tasks.service';
import { auditTimestamp } from 'app/organization/offices/view-office/change-history-tab/office-audit';
import {
  AuditEvent,
  CreditQueueRecord,
  Queue,
  QueuePage,
  OperationsTask,
  validTaskKey,
  creditTask,
  enrollmentTasks,
  pendingClientTask,
  prospectTask,
  waitingDays,
  agingCategory,
  validId
} from './operations-task.model';

type ServerRecord = Record<string, unknown>;

/** Server JSON is untrusted: narrow it to a plain object before reading any field. */
function isRecord(value: unknown): value is ServerRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function hasOptionalText(row: ServerRecord, fields: string[]): boolean {
  return fields.every((field) => row[field] == null || typeof row[field] === 'string');
}
function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function isProspectRecord(row: ServerRecord): row is ServerRecord & PendingProspect {
  return hasOptionalText(row, [
    'displayName',
    'externalRef',
    'registrationStatus',
    'currentStage'
  ]);
}
function isEnrollmentRecord(row: ServerRecord): row is ServerRecord & EnrollmentCase {
  return (
    hasOptionalText(row, [
      'clientName',
      'accountNo'
    ]) &&
    Array.isArray(row.enrollmentStages) &&
    row.enrollmentStages.every((stage) => isRecord(stage) && typeof stage.name === 'string')
  );
}
function isCreditRecord(row: ServerRecord): row is ServerRecord & CreditQueueRecord {
  return (
    hasOptionalText(row, [
      'clientName',
      'accountNo'
    ]) && isRecord(row.status)
  );
}

@Injectable({ providedIn: 'root' })
export class OperationsDataService {
  private readonly tasks = inject(TasksService);
  private readonly system = inject(SystemService);
  private readonly loans = inject(LoansService);
  private readonly auth = inject(AuthenticationService);
  private readonly settings = inject(SettingsService);
  private readonly core = inject(CoreQueuesService);
  readonly pageSize = 25;
  /** Xmylo: the /v2 queues exist only where the savings plugin runs. Without it, core banking supplies them. */
  readonly addon = environment.enableEnrollmentPipeline;

  hasPermission(permission: string): boolean {
    const permissions = this.auth.getCredentials()?.permissions ?? [];
    return (
      permissions.includes('ALL_FUNCTIONS') ||
      permissions.includes('ALL_FUNCTIONS_READ') ||
      permissions.includes(permission)
    );
  }
  /** Who and where the data belongs to: server, tenant and user. Changing it invalidates any selection. */
  identity(): string {
    const user = this.auth.getCredentials();
    return JSON.stringify([
      this.settings.serverHost,
      this.settings.tenantIdentifier,
      user?.userId,
      user?.staffId,
      user?.officeId,
      user?.permissions
    ]);
  }
  /** Identity plus the business date used for aging. A date-only change refreshes ages but keeps selection. */
  scope(): string {
    const date = this.settings.businessDate;
    return JSON.stringify([
      date instanceof Date && Number.isFinite(date.getTime()) ? [
            date.getFullYear(),
            date.getMonth() + 1,
            date.getDate()
          ] : null,
      this.identity()
    ]);
  }
  /** Xmylo: the same queues from core banking. It has no separate prospect register, so there is no such queue. */
  private loadCore(queue: Queue, pageIndex: number): Observable<QueuePage> {
    const empty: QueuePage = { queue, state: 'denied', tasks: [], total: null, count: 0 };
    if (queue === 'registrations' || !this.hasPermission(queue === 'enrollment' ? 'READ_CLIENT' : 'READ_LOAN'))
      return of(empty);
    const offset = pageIndex * this.pageSize;
    const day = this.businessDay();
    const page: Observable<{ total: number; count: number; tasks: OperationsTask[] }> =
      queue === 'enrollment'
        ? this.core.pendingClients(offset, this.pageSize).pipe(
            map(({ pageItems, totalFilteredRecords }) => ({
              total: totalFilteredRecords,
              count: pageItems.length,
              // Fineract can list a customer once per identity document
              tasks: [
                ...new Map(
                  pageItems.map((row) => [
                    row.id,
                    row
                  ])
                ).values()
              ].flatMap((row) => pendingClientTask(row, day))
            }))
          )
        : this.core.loans(queue === 'approval' ? AWAITING_APPROVAL : AWAITING_PAYOUT, offset, this.pageSize).pipe(
            map(({ pageItems, totalFilteredRecords }) => ({
              total: totalFilteredRecords,
              count: pageItems.length,
              tasks: pageItems.flatMap((row) => this.coreLoanTask(row, queue, day))
            }))
          );
    return page.pipe(
      timeout(30000),
      map((result): QueuePage => ({ queue, state: 'ready', ...result })),
      catchError(() => of({ ...empty, state: 'error' as const }))
    );
  }
  /** Approval waits from the day of application; payout waits from the day of approval. */
  private coreLoanTask(row: PendingLoan, queue: 'approval' | 'disbursement', day: number[] | null): OperationsTask[] {
    if (!validId(row.id)) throw new Error('Invalid loan');
    const since = queue === 'approval' ? row.timeline?.submittedOnDate : row.timeline?.approvedOnDate;
    const days = waitingDays(since, day);
    return creditTask({ ...row, loanId: row.id, submittedOnDate: row.timeline?.submittedOnDate }, queue, day).map(
      (task) => ({ ...task, startedAt: since, daysWaiting: days, agingCategory: agingCategory(days) })
    );
  }
  private businessDay(): number[] | null {
    const date = this.settings.businessDate;
    return date instanceof Date && Number.isFinite(date.getTime()) ? [
          date.getFullYear(),
          date.getMonth() + 1,
          date.getDate()
        ] : null;
  }
  load(queue: Queue, pageIndex: number): Observable<QueuePage> {
    if (!this.addon) return this.loadCore(queue, pageIndex);
    const permissions = queue === 'registrations' ? ['READ_PROSPECT'] : queue === 'enrollment' ? [
              'READ_CLIENT',
              'READ_ENROLLMENT_STATUS'
            ] : ['READ_LOAN'];
    const empty: QueuePage = { queue, state: 'denied', tasks: [], total: null, count: 0 };
    if (!permissions.every((permission) => this.hasPermission(permission))) return of(empty);
    const offset = pageIndex * this.pageSize;
    const date = this.settings.businessDate;
    const businessDate = date instanceof Date && Number.isFinite(date.getTime()) ? [
            date.getFullYear(),
            date.getMonth() + 1,
            date.getDate()
          ] : null;
    return defer(() =>
      queue === 'registrations'
        ? this.tasks.getPendingProspects({ offset, limit: this.pageSize, orderBy: 'prospectId', sortOrder: 'ASC' })
        : queue === 'enrollment'
          ? this.tasks.getEnrollmentCases({ view: 'enrollment', offset, limit: this.pageSize }, true)
          : this.tasks.getCreditApplications(
              {
                status: queue === 'approval' ? 100 : 200,
                offset,
                limit: this.pageSize,
                orderBy: 'submittedOnDate',
                sortOrder: 'ASC'
              },
              true
            )
    ).pipe(
      timeout(30000),
      map((response: unknown): QueuePage => {
        const rows = isRecord(response) ? response.pageItems : undefined;
        const total = isRecord(response) ? response.totalFilteredRecords : undefined;
        if (
          !Array.isArray(rows) ||
          !rows.every(isRecord) ||
          rows.length > this.pageSize ||
          typeof total !== 'number' ||
          !Number.isSafeInteger(total) ||
          total < 0 ||
          (rows.length > 0 && total < offset + rows.length) ||
          (rows.length === 0 && total > offset)
        )
          throw new Error('Invalid queue page');
        const identities = rows.map(
          (row) => row[queue === 'registrations' ? 'prospectId' : queue === 'enrollment' ? 'clientId' : 'loanId']
        );
        if (!identities.every(validId) || new Set(identities.map(String)).size !== rows.length)
          throw new Error('Invalid identities');
        const tasks = rows.flatMap((row) => {
          if (queue === 'registrations') {
            if (!isProspectRecord(row)) throw new Error('Invalid queue record');
            return prospectTask(row);
          }
          if (queue === 'enrollment') {
            if (!isEnrollmentRecord(row)) throw new Error('Invalid enrollment record');
            return enrollmentTasks(row);
          }
          if (!isCreditRecord(row)) throw new Error('Invalid queue record');
          return creditTask(row, queue, businessDate);
        });
        if (new Set(tasks.map((task) => task.key)).size !== tasks.length) throw new Error('Duplicate task');
        return { queue, state: 'ready', tasks, total, count: rows.length };
      }),
      catchError(() => of({ ...empty, state: 'error' as const }))
    );
  }
  /** Resolve existing qualified loan/client identities without scanning queue pages. */
  lookupTask(key: string): Observable<OperationsTask | null> {
    if (!validTaskKey(key)) return of(null);
    const [
      resource,
      id,
      stage
    ] = key.split(':');
    const date = this.settings.businessDate;
    const businessDate = date instanceof Date && Number.isFinite(date.getTime()) ? [
            date.getFullYear(),
            date.getMonth() + 1,
            date.getDate()
          ] : null;
    if (resource === 'loan' && this.hasPermission('READ_LOAN')) {
      return this.loans.getLoanAccountDetails(id).pipe(
        timeout(30000),
        map((row) => {
          if (!row || String(row.id) !== id || !validId(row.id) || [
              row.clientName,
              row.accountNo
            ].some((value) => value != null && typeof value !== 'string')) return null;
          if (!this.addon) return this.coreLoanTask(row, stage as 'approval' | 'disbursement', businessDate)[0] ?? null;
          return (
            creditTask(
              { ...row, loanId: row.id, submittedOnDate: row.timeline?.submittedOnDate },
              stage as 'approval' | 'disbursement',
              businessDate
            )[0] ?? null
          );
        }),
        catchError(() => of(null))
      );
    }
    if (!this.addon && resource === 'enrollment' && this.hasPermission('READ_CLIENT')) {
      return this.core.client(id).pipe(
        timeout(30000),
        map((row) => (String(row?.id) === id ? pendingClientTask(row, businessDate)[0] : null)),
        catchError(() => of(null))
      );
    }
    if (
      resource === 'enrollment' &&
      this.hasPermission('READ_CLIENT') &&
      this.hasPermission('READ_ENROLLMENT_STATUS')
    ) {
      return this.tasks
        .getEnrollmentCases({ view: 'enrollment', clientId: id, offset: 0, limit: this.pageSize }, true)
        .pipe(
          timeout(30000),
          map((response) => {
            if (!Array.isArray(response?.pageItems) || response.pageItems.length !== 1) return null;
            const row = response.pageItems[0];
            if (
              String(row?.clientId) !== id ||
              !validId(row.clientId) ||
              (row.clientName != null && typeof row.clientName !== 'string') ||
              !Array.isArray(row.enrollmentStages) ||
              row.enrollmentStages.some((stage) => !stage)
            )
              return null;
            return enrollmentTasks(row).find((task) => task.key === key) ?? null;
          }),
          catchError(() => of(null))
        );
    }
    // Prospect search has no exact prospect-ID lookup. Never substitute a name or client ID.
    return of(null);
  }

  /** Loan events only: audit permission alone must not expose unrelated customer/compliance records. */
  audits(resourceId?: string): Observable<AuditEvent[] | null> {
    if (!this.hasPermission('READ_AUDIT') || !this.hasPermission('READ_LOAN')) return of(null);
    const filters = [{ type: 'entityName', value: 'LOAN' }];
    if (resourceId) {
      if (!validId(resourceId)) return of(null);
      filters.push({ type: 'resourceId', value: resourceId });
    }
    return this.system.getAuditTrails(filters, 'madeOnDate', 'DESC', 0, 10).pipe(
      timeout(30000),
      map((response: unknown) => {
        const rows = isRecord(response) ? response.pageItems : undefined;
        if (!Array.isArray(rows) || rows.length > 10) throw new Error('Invalid audits');
        // Drop other entity types instead of discarding the loan events returned with them.
        return rows
          .filter((row): row is ServerRecord => isRecord(row) && row.entityName === 'LOAN')
          .map((row): AuditEvent => {
            // Fineract sends date-time arrays as local wall-clock parts.
            const madeOnDate = Array.isArray(row.madeOnDate) ? auditTimestamp(row.madeOnDate) : row.madeOnDate;
            if (
              !validId(row.id) ||
              !validId(row.resourceId) ||
              (resourceId && String(row.resourceId) !== resourceId) ||
              (typeof madeOnDate !== 'number' && typeof madeOnDate !== 'string') ||
              !Number.isFinite(new Date(madeOnDate).getTime()) ||
              !hasOptionalText(row, [
                'maker',
                'actionName',
                'processingResult'
              ])
            )
              throw new Error('Invalid audit event');
            return {
              id: Number(row.id),
              madeOnDate,
              maker: optionalText(row.maker),
              actionName: optionalText(row.actionName),
              entityName: 'LOAN',
              resourceId: Number(row.resourceId),
              processingResult: optionalText(row.processingResult)
            };
          });
      }),
      catchError(() => of(null))
    );
  }
}
