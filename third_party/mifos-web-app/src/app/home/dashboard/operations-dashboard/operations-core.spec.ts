/** Xmylo: the operations queues as this bank runs them, from core banking and never from /v2. */
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { AuthenticationService } from 'app/core/authentication/authentication.service';
import { LoansService } from 'app/loans/loans.service';
import { SettingsService } from 'app/settings/settings.service';
import { SystemService } from 'app/system/system.service';
import { TasksService } from 'app/tasks/tasks.service';
import { of } from 'rxjs';
import { OperationsDataService } from './operations-data.service';
import { OperationsTask, Queue, QueuePage } from './operations-task.model';

describe('Operations queues from core banking', () => {
  let service: OperationsDataService;
  let http: HttpTestingController;
  let permissions: string[];
  const loans = { getLoanAccountDetails: jest.fn() };
  const read = (queue: Queue, answer?: unknown) => {
    let page: QueuePage;
    service.load(queue, 0).subscribe((value) => (page = value));
    if (answer !== undefined) {
      const request = http.expectOne((r) => r.url === (queue === 'enrollment' ? '/clients' : '/loans'));
      if (answer instanceof HttpErrorResponse) request.flush('', { status: answer.status, statusText: 'x' });
      else request.flush(answer as object);
      return { page: page!, params: request.request.params };
    }
    return { page: page!, params: null };
  };

  beforeEach(() => {
    permissions = [
      'READ_CLIENT',
      'READ_LOAN'
    ];
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TasksService, useValue: {} },
        { provide: SystemService, useValue: {} },
        { provide: LoansService, useValue: loans },
        { provide: AuthenticationService, useValue: { getCredentials: () => ({ permissions }) } },
        { provide: SettingsService, useValue: { businessDate: new Date(2026, 11, 23) } }
      ]
    });
    service = TestBed.inject(OperationsDataService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('lists a pending customer once, with the days waited', () => {
    const ada = { id: 7, displayName: 'Ada', status: { id: 100 }, timeline: { submittedOnDate: [
          2026,
          12,
          10
        ] } };
    const { page, params } = read('enrollment', { totalFilteredRecords: 2, pageItems: [
        ada,
        ada
      ] });
    expect(params!.get('status')).toBe('pending');
    expect(
      page.tasks.map((t) => [
        t.key,
        t.daysWaiting,
        t.agingCategory
      ])
    ).toEqual([[
        'enrollment:7:ACTIVATION',
        13,
        'overdue'
      ]]);
  });

  it('counts approval from the application day and payout from the approval day', () => {
    const timeline = { submittedOnDate: [
        2026,
        12,
        1
      ], approvedOnDate: [
        2026,
        12,
        20
      ] };
    const loan = (id: number) => ({ id: 3, clientId: 2, status: { id }, timeline });
    const approval = read('approval', { totalFilteredRecords: 1, pageItems: [loan(100)] });
    expect(approval.params!.get('status')).toBe('100');
    expect(approval.page.tasks[0].daysWaiting).toBe(22);
    const payout = read('disbursement', { totalFilteredRecords: 1, pageItems: [loan(200)] });
    expect([
      payout.page.tasks[0].daysWaiting,
      payout.page.tasks[0].agingCategory
    ]).toEqual([
      3,
      'on-time'
    ]);
  });

  it('shows a failure or a wrong answer as an error, never as an empty queue', () => {
    expect(read('approval', new HttpErrorResponse({ status: 500 })).page.state).toBe('error');
    expect(read('approval', { pageItems: null }).page.state).toBe('error');
    expect(read('approval', { totalFilteredRecords: 1, pageItems: [{ id: 3, status: { id: 300 } }] }).page.state).toBe(
      'error'
    );
  });

  it('asks for nothing without permission, and has no prospect queue', () => {
    permissions = [];
    expect(read('approval').page.state).toBe('denied');
    expect(read('enrollment').page.state).toBe('denied');
    permissions = ['ALL_FUNCTIONS'];
    expect(read('registrations').page.state).toBe('denied');
  });

  it('opens a linked task by its id', () => {
    let task: OperationsTask | null = null;
    service.lookupTask('enrollment:7:ACTIVATION').subscribe((value) => (task = value));
    http.expectOne('/clients/7').flush({ id: 7, status: { id: 100 }, timeline: {} });
    expect(task!.key).toBe('enrollment:7:ACTIVATION');
    loans.getLoanAccountDetails.mockReturnValue(
      of({ id: 3, status: { id: 200 }, timeline: { approvedOnDate: [
            2026,
            12,
            20
          ] } })
    );
    service.lookupTask('loan:3:disbursement').subscribe((value) => (task = value));
    expect(task!.daysWaiting).toBe(3);
  });
});
