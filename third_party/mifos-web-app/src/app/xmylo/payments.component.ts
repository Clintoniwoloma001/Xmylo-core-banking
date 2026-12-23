/** Xmylo: digital payments. Totals by provider, payments needing attention, and settlement reconciliation. */
import { ChangeDetectionStrategy, Component, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { XmyloScreen } from './xmylo-screen';

const lagosDay = (daysAgo: number) =>
  new Date(Date.now() + 3_600_000 - daysAgo * 86_400_000).toISOString().slice(0, 10);

@Component({
  selector: 'xmylo-payments',
  templateUrl: './payments.component.html',
  styleUrls: ['./xmylo.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    FormsModule
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class PaymentsComponent extends XmyloScreen implements OnInit {
  readonly data = signal<any>(null);
  readonly result = signal<any>(null);
  from = lagosDay(6);
  to = lagosDay(0);
  provider = '';
  csv = '';

  readonly differences = [
    { key: 'amountDiffers', title: 'Amount differs' },
    { key: 'statusDiffers', title: 'Status differs' },
    { key: 'notInFile', title: "In our records, not in the provider's file" },
    { key: 'notInBank', title: "In the provider's file, not in our records" },
    { key: 'duplicates', title: "Listed twice in the provider's file" }
  ];

  async ngOnInit() {
    await this.run(async () => {
      this.access.set(await this.api.get('me'));
      if (this.access()!.payments) await this.load();
    });
  }

  private async load() {
    this.data.set(await this.api.get(`payments?from=${this.from}&to=${this.to}`));
  }

  show() {
    this.result.set(null);
    return this.run(() => this.load());
  }

  save() {
    return this.download(`payments/export?from=${this.from}&to=${this.to}`);
  }

  readonly reason: Record<string, string> = {};

  resolve(reference: string, outcome: 'paid' | 'refund') {
    return this.run(async () => {
      await this.api.post(`payments/${reference}/resolve`, { outcome, reason: this.reason[reference] });
      await this.load();
    });
  }

  tries(p: any): string {
    return p.attempts.map((a: any) => `${a.rail}: ${a.message ?? a.state}`).join('; ');
  }

  async pick(event: Event) {
    this.csv = (await (event.target as HTMLInputElement).files?.[0]?.text()) ?? '';
  }

  reconcile() {
    return this.run(async () =>
      this.result.set(
        await this.api.post('payments/reconcile', {
          from: this.from,
          to: this.to,
          provider: this.provider || null,
          csv: this.csv
        })
      )
    );
  }

  tone(status: string): string {
    return status === 'successful' ? 'good' : [
            'failed',
            'reversed',
            'needs_review'
          ].includes(status) ? 'bad' : 'wait';
  }
}
