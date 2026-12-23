/** Xmylo: reports produced and emailed by themselves (end of day, weekly, end of month), and what was sent. */
import { ChangeDetectionStrategy, Component, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { downloadBlob } from 'app/core/utils/file-download.utils';
import { XmyloScreen } from './xmylo-screen';

const DAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday'
];

@Component({
  selector: 'xmylo-scheduled-reports',
  templateUrl: './scheduled-reports.component.html',
  styleUrls: ['./xmylo.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    FormsModule
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class ScheduledReportsComponent extends XmyloScreen implements OnInit {
  readonly data = signal<any>(null);
  /** The schedule being edited, or null. */
  readonly form = signal<any>(null);
  readonly days = DAYS;
  readonly monthDays = Array.from({ length: 28 }, (_, i) => i + 1);
  testTo = '';
  emails = '';

  ngOnInit() {
    this.run(async () => {
      this.access.set(await this.api.get('me'));
      if (this.access()?.scheduledReports) await this.load();
    });
  }

  private async load() {
    this.data.set(await this.api.get('reports'));
  }

  when(s: any): string {
    if (s.frequency === 'daily') return `Every day at ${s.time}`;
    if (s.frequency === 'weekly') return `Every ${DAYS[s.weekday]} at ${s.time}`;
    return `${s.monthDay === 'last' ? 'Last day' : `Day ${s.monthDay}`} of the month at ${s.time}`;
  }

  period(x: { from: string; to: string }): string {
    return x.from === x.to ? x.from : `${x.from} to ${x.to}`;
  }

  office(id: number): string {
    return this.data()?.offices.find((o: any) => o.id === id)?.name ?? '';
  }

  edit(s: any = null) {
    this.emails = (s?.recipients ?? []).join('\n');
    this.form.set(
      s
        ? { ...s, reports: [...s.reports] }
        : {
            name: '',
            frequency: 'daily',
            time: '02:30',
            weekday: 1,
            monthDay: 1,
            format: 'xlsx',
            officeId: this.data().offices[0]?.id,
            reports: [],
            active: true
          }
    );
  }

  toggle(name: string) {
    const f = this.form();
    f.reports = f.reports.includes(name) ? f.reports.filter((r: string) => r !== name) : [...f.reports, name];
  }

  save() {
    const f = this.form();
    const body = {
      ...f,
      weekday: Number(f.weekday ?? 1),
      monthDay: f.monthDay === 'last' ? 'last' : Number(f.monthDay ?? 1),
      officeId: Number(f.officeId),
      recipients: this.emails.split(/[\s,;]+/).filter(Boolean)
    };
    return this.run(async () => {
      await this.api.post(f.id ? `reports/schedules/${f.id}` : 'reports/schedules', body);
      this.form.set(null);
      await this.load();
    }, 'Schedule saved.');
  }

  remove(s: any) {
    if (!window.confirm(`Delete the schedule "${s.name}"? Reports already produced are kept.`)) return;
    this.run(async () => {
      await this.api.post(`reports/schedules/${s.id}/delete`);
      await this.load();
    }, 'Schedule deleted.');
  }

  now(s: any, email: boolean) {
    if (email && !window.confirm(`Email "${s.name}" to ${s.recipients.join(', ')} now?`)) return;
    this.run(
      async () => {
        const r = await this.api.post(`reports/schedules/${s.id}/run`, { email });
        await this.load();
        if (r.problem) throw new Error(r.problem);
      },
      email ? 'Sent.' : 'Ready to download below.'
    );
  }

  retry(r: any) {
    this.run(async () => {
      const done = await this.api.post(`reports/runs/${r.id}/retry`);
      await this.load();
      if (done.problem) throw new Error(done.problem);
    }, 'Done.');
  }

  file(r: any, index: number) {
    this.run(async () => {
      const f = await this.api.get<{ fileName: string; base64: string }>(`reports/runs/${r.id}/${index}`);
      const bytes = Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0));
      downloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), f.fileName);
    });
  }

  test() {
    this.run(() => this.api.post('reports/test-email', { to: this.testTo }), `Test email sent to ${this.testTo}.`);
  }

  status(r: any): [
    string,
    string
  ] {
    if (r.status === 'sent') return ['Emailed', 'good'];
    if (r.status === 'ready') return ['Ready', 'good'];
    if (r.status === 'failed') return ['Failed', 'bad'];
    return ['Trying again', 'wait'];
  }
}
