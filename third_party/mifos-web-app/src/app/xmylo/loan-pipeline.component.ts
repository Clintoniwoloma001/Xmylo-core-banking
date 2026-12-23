/** Xmylo: loans on their way to being paid out: waiting for approval, then waiting for payout. From core banking. */
import { ChangeDetectionStrategy, Component, computed, inject, input, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Observable, firstValueFrom, timeout } from 'rxjs';
import { calendarDay, waitingDays } from 'app/home/dashboard/operations-dashboard/operations-task.model';
import { SettingsService } from 'app/settings/settings.service';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { AWAITING_APPROVAL, AWAITING_PAYOUT, CorePage, CoreQueuesService, PendingLoan } from './core-queues.service';

const PAGE = 200;
const MOST = 1000;
export const TOO_LONG = 10;

interface Office {
  id: number;
  name: string;
  hierarchy?: string;
}
interface PipelineRow {
  loan: PendingLoan;
  stage: string;
  since: number[] | undefined;
  days: number | null;
  amount: number;
}

@Component({
  selector: 'xmylo-loan-pipeline',
  templateUrl: './loan-pipeline.component.html',
  styleUrls: ['./xmylo.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    FormsModule
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class LoanPipelineComponent implements OnInit {
  private queues = inject(CoreQueuesService);
  private settings = inject(SettingsService);
  readonly offices = input<Office[]>([]);
  readonly products = input<{ id: number; name: string }[]>([]);
  readonly office = signal<number | ''>('');
  readonly product = signal<number | ''>('');
  readonly busy = signal(false);
  readonly error = signal(false);
  /** Null until read, so a failure is never shown as "no loans". */
  readonly loans = signal<PendingLoan[] | null>(null);
  readonly cut = signal(false);
  readonly tooLong = TOO_LONG;

  readonly rows = computed<PipelineRow[]>(() => {
    const today = this.settings.businessDate;
    const day = today instanceof Date && Number.isFinite(today.getTime()) ? [
            today.getFullYear(),
            today.getMonth() + 1,
            today.getDate()
          ] : null;
    const branches = this.branches();
    return (this.loans() ?? [])
      .filter((loan) => !branches || branches.has(loan.clientOfficeId!))
      .filter((loan) => this.product() === '' || loan.loanProductId === this.product())
      .map((loan) => {
        const approved = loan.status.id === AWAITING_PAYOUT;
        const since = approved ? loan.timeline?.approvedOnDate : loan.timeline?.submittedOnDate;
        return {
          loan,
          stage: approved ? 'Approved, waiting for payout' : 'Waiting for approval',
          since,
          days: waitingDays(since, day),
          amount: (approved ? loan.approvedPrincipal : loan.principal) ?? 0
        };
      })
      .sort((a, b) => (b.days ?? -1) - (a.days ?? -1) || a.loan.id - b.loan.id);
  });
  readonly totals = computed(() =>
    [
      { title: 'Waiting for approval', rows: this.rows().filter((r) => r.loan.status.id === AWAITING_APPROVAL) },
      { title: 'Approved, waiting for payout', rows: this.rows().filter((r) => r.loan.status.id === AWAITING_PAYOUT) },
      { title: `Waiting more than ${TOO_LONG} days`, rows: this.rows().filter((r) => (r.days ?? 0) > TOO_LONG) }
    ].map(({ title, rows }) => ({ title, count: rows.length, amount: rows.reduce((sum, r) => sum + r.amount, 0) }))
  );
  /** A branch includes the branches under it. */
  private readonly branches = computed(() => {
    const id = this.office();
    if (id === '') return null;
    const chosen = this.offices().find((o) => o.id === id);
    return new Set(
      this.offices()
        .filter((o) => o.id === id || (!!chosen?.hierarchy && !!o.hierarchy?.startsWith(chosen.hierarchy)))
        .map((o) => o.id)
    );
  });

  ngOnInit() {
    return this.load();
  }

  async load() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(false);
    try {
      const [
        approval,
        payout
      ] = await Promise.all([
        this.all(AWAITING_APPROVAL),
        this.all(AWAITING_PAYOUT)
      ]);
      // A loan approved between the two reads is in both lists: keep the later step.
      const byId = new Map(
        [
          ...approval.items,
          ...payout.items
        ].map((loan) => [
          loan.id,
          loan
        ])
      );
      this.loans.set([...byId.values()]);
      this.cut.set(approval.cut || payout.cut);
    } catch {
      this.loans.set(null);
      this.error.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  date(parts: number[] | undefined): string {
    const day = calendarDay(parts);
    return day === null
      ? ''
      : new Date(day * 86_400_000).toLocaleDateString('en-NG', { dateStyle: 'medium', timeZone: 'UTC' });
  }

  naira(n: number): string {
    return `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  private async all(status: number): Promise<{ items: PendingLoan[]; cut: boolean }> {
    const items: PendingLoan[] = [];
    for (let offset = 0; offset < MOST; offset += PAGE) {
      const page: CorePage<PendingLoan> = await firstValueFrom(
        (this.queues.loans(status, offset, PAGE) as Observable<CorePage<PendingLoan>>).pipe(timeout(30_000))
      );
      items.push(...page.pageItems.filter((loan) => loan.status?.id === status));
      if (offset + PAGE >= page.totalFilteredRecords) return { items, cut: false };
    }
    return { items, cut: true };
  }
}
