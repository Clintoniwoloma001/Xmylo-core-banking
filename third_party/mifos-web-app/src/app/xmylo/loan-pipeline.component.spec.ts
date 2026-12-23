import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { TranslateModule } from '@ngx-translate/core';
import { SettingsService } from 'app/settings/settings.service';
import { of, throwError } from 'rxjs';
import { CoreQueuesService } from './core-queues.service';
import { LoanPipelineComponent } from './loan-pipeline.component';

const loan = (id: number, status: number, office: number, submitted: number, amount: number) => ({
  id,
  accountNo: `00${id}`,
  clientId: id,
  clientName: `Customer ${id}`,
  clientOfficeId: office,
  loanProductId: 1,
  principal: amount,
  approvedPrincipal: amount - 100,
  status: { id: status },
  timeline: { submittedOnDate: [
      2026,
      12,
      submitted
    ], approvedOnDate: [
      2026,
      12,
      20
    ] }
});

describe('Loan pipeline', () => {
  const queues = { loans: jest.fn() };
  const create = async () => {
    const fixture = TestBed.createComponent(LoanPipelineComponent);
    fixture.componentRef.setInput('offices', [
      { id: 1, name: 'Head Office', hierarchy: '.' },
      { id: 5, name: 'Yaba', hierarchy: '.5.' },
      { id: 6, name: 'Abuja', hierarchy: '.6.' }
    ]);
    fixture.detectChanges();
    while (fixture.componentInstance.busy()) await new Promise((r) => setTimeout(r));
    fixture.detectChanges();
    return fixture;
  };
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [
        LoanPipelineComponent,
        TranslateModule.forRoot()
      ],
      providers: [
        provideRouter([]),
        { provide: CoreQueuesService, useValue: queues },
        { provide: SettingsService, useValue: { businessDate: new Date(2026, 11, 23) } }
      ]
    });
  });

  it('counts each loan once, longest waiting first, and filters by branch with those under it', async () => {
    const rows: Record<number, unknown[]> = {
      100: [
        loan(1, 100, 5, 1, 1000),
        loan(2, 100, 6, 22, 2000),
        loan(3, 100, 5, 5, 3000)
      ],
      200: [loan(3, 200, 5, 5, 3000)] // approved between the two reads
    };
    queues.loans.mockImplementation((status: number) =>
      of({ totalFilteredRecords: rows[status].length, pageItems: rows[status] })
    );
    const fixture = await create();
    const it = fixture.componentInstance;
    expect(
      it.rows().map((r) => [
        r.loan.id,
        r.days
      ])
    ).toEqual([
      [
        1,
        22
      ],
      [
        3,
        3
      ],
      [
        2,
        1
      ]
    ]);
    expect(
      it.totals().map((t) => [
        t.count,
        t.amount
      ])
    ).toEqual([
      [
        2,
        3000
      ],
      [
        1,
        2900
      ],
      [
        1,
        1000
      ]
    ]);
    it.office.set(6);
    expect(it.rows().map((r) => r.loan.id)).toEqual([2]);
    it.office.set(1);
    expect(it.rows()).toHaveLength(3);
    expect(fixture.nativeElement.textContent).toContain('₦2,900.00');
  });

  it('says so when the loans cannot be read, instead of showing none', async () => {
    queues.loans.mockReturnValue(throwError(() => new Error('down')));
    const text = (await create()).nativeElement.textContent;
    expect(text).toContain('could not be loaded');
    expect(text).not.toContain('No loans are waiting');
  });
});
