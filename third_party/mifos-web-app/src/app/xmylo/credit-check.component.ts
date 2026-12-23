/** Xmylo: the credit check on a loan. Bureau record (CreditChek, or Dojah), scorecard, decision and override. */
import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { XmyloScreen } from './xmylo-screen';

@Component({
  selector: 'xmylo-credit-check',
  templateUrl: './credit-check.component.html',
  styleUrls: ['./xmylo.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    FormsModule
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class CreditCheckComponent extends XmyloScreen implements OnInit {
  private route = inject(ActivatedRoute);
  readonly decision = signal<any>(null);
  readonly loaded = signal(false);
  loanId = '';
  income = '';
  consent = false;
  reason = '';

  async ngOnInit() {
    this.loanId = this.route.parent!.snapshot.params['loanId'];
    await this.run(async () => {
      this.access.set(await this.api.get('me'));
      if (this.access()!.credit) await this.load();
      this.loaded.set(true);
    });
  }

  private async load() {
    const { decisions } = await this.api.get(`credit?loanId=${this.loanId}`);
    this.decision.set(decisions.length ? await this.api.get(`credit/${decisions[0].id}`) : null);
  }

  check() {
    return this.run(async () => {
      await this.api.post(`credit/loans/${this.loanId}`, {
        monthlyIncome: Number(this.income.replace(/,/g, '')),
        consent: this.consent
      });
      await this.load();
    }, 'Credit check finished.');
  }

  override(decision: 'approve' | 'decline') {
    return this.run(async () => {
      await this.api.post(`credit/${this.decision().id}/override`, { decision, reason: this.reason });
      this.reason = '';
      await this.load();
    }, 'Override recorded.');
  }

  word(status: string): string {
    return (
      ({ approve: 'Passed', refer: 'Needs a person to decide', decline: 'Declined' } as Record<string, string>)[
        status
      ] ?? status
    );
  }

  tone(status: string): string {
    return status === 'approve' ? 'good' : status === 'decline' ? 'bad' : 'wait';
  }

  at(ms: number): string {
    return this.time(new Date(ms).toISOString());
  }
}
