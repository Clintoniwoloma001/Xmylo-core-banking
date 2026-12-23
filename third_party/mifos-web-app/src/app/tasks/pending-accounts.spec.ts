/** Xmylo: approval queues must hold only what is waiting. Core banking ignores sqlSearch, so it must not be relied on. */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { TasksService } from './tasks.service';

describe('Accounts waiting for approval', () => {
  let http: HttpTestingController;
  let ids: number[];
  const keep = (page: { pageItems: { id: number }[] }) => (ids = page.pageItems.map((row) => row.id));
  const loans = (status: string, id: number) =>
    http
      .expectOne((r) => r.url === '/loans' && r.params.get('status') === status && !r.params.has('sqlSearch'))
      .flush({ totalFilteredRecords: 1, pageItems: [{ id, status: { id: +status } }] });
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [
        provideHttpClient(),
        provideHttpClientTesting()
      ] });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('asks for loans by status', () => {
    TestBed.inject(TasksService).getAllLoansToBeApproved().subscribe(keep);
    loans('100', 2);
    loans('200', 3);
    expect(ids).toEqual([
      2,
      3
    ]);
    TestBed.inject(TasksService).getAllLoansToBeDisbursed().subscribe(keep);
    loans('200', 3);
    expect(ids).toEqual([3]);
  });

  it('leaves active savings accounts out', () => {
    TestBed.inject(TasksService).getAllSavingsToBeApproved().subscribe(keep);
    const request = http.expectOne((r) => r.url === '/savingsaccounts');
    expect(request.request.params.get('sortOrder')).toBe('DESC');
    request.flush({ pageItems: [
        300,
        200,
        100,
        600
      ].map((id) => ({ id, status: { id } })) });
    expect(ids).toEqual([
      200,
      100
    ]);
  });
});
