/** Xmylo: compliance and audit. Customer screening results, cases, sanctions and PEP lists, STR / CTR reports, audit log. */
import { ChangeDetectionStrategy, Component, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatTab, MatTabGroup } from '@angular/material/tabs';
import { STANDALONE_SHARED_IMPORTS } from 'app/standalone-shared.module';
import { XmyloScreen } from './xmylo-screen';

const TABS = [
  'overview',
  'customers',
  'cases',
  'screen',
  'lists',
  'reports',
  'audit'
] as const;

@Component({
  selector: 'xmylo-compliance',
  templateUrl: './compliance.component.html',
  styleUrls: ['./xmylo.scss'],
  imports: [
    ...STANDALONE_SHARED_IMPORTS,
    FormsModule,
    MatTabGroup,
    MatTab
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class ComplianceComponent extends XmyloScreen implements OnInit {
  readonly overview = signal<any>(null);
  readonly customers = signal<any>(null);
  readonly cases = signal<any[]>([]);
  readonly openCase = signal<any>(null);
  readonly answer = signal<any>(null);
  readonly lists = signal<any>(null);
  readonly reports = signal<any[]>([]);
  readonly audit = signal<any>({ events: [], types: [] });
  readonly seal = signal<any>(null);

  result = '';
  caseStatus = 'active';
  note = '';
  person = { firstName: '', middleName: '', lastName: '', dateOfBirth: '' };
  newCase = { kind: 'transaction', clientId: '', title: '', note: '' };
  upload = { name: '', kind: 'sanction', csv: '', file: '' };
  report = { kind: 'STR', clientId: '', caseId: null as number | null, days: 30, narrative: '' };
  reference: Record<number, string> = {};
  auditType = '';
  auditClient = '';
  private tab = 0;

  async ngOnInit() {
    await this.run(async () => {
      this.access.set(await this.api.get('me'));
      if (this.access()!.compliance) await this.load();
    });
  }

  change(index: number) {
    this.tab = index;
    this.openCase.set(null);
    this.run(() => this.load());
  }

  private async load() {
    switch (TABS[this.tab]) {
      case 'overview':
        return this.overview.set(await this.api.get('compliance/overview'));
      case 'customers':
        return this.customers.set(
          await this.api.get(`compliance/customers${this.result ? `?result=${encodeURIComponent(this.result)}` : ''}`)
        );
      case 'cases':
        return this.cases.set(
          (await this.api.get(`compliance/cases${this.caseStatus ? `?status=${this.caseStatus}` : ''}`)).cases
        );
      case 'lists':
        return this.lists.set(await this.api.get('compliance/watchlists'));
      case 'reports':
        return this.reports.set((await this.api.get('compliance/reports')).reports);
      case 'audit':
        if (this.canAudit()) this.audit.set(await this.api.get(`compliance/audit?${this.auditQuery()}`));
        return;
      default:
        return;
    }
  }

  canAudit() {
    return !!this.access()?.complianceOfficer;
  }

  refresh() {
    return this.run(() => this.load());
  }

  act(work: () => Promise<unknown>, done: string) {
    return this.run(async () => {
      await work();
      await this.load();
    }, done);
  }

  tone(result: string): string {
    if (/restrict|fail|review/i.test(result ?? '')) return 'bad';
    if (/clear|approved|filed|closed/i.test(result ?? '')) return 'good';
    return 'wait';
  }

  // ---- cases
  showCase(id: number) {
    this.note = '';
    return this.run(async () => this.openCase.set(await this.api.get(`compliance/cases/${id}`)));
  }

  saveCase(status?: string) {
    const c = this.openCase();
    return this.act(async () => {
      this.openCase.set({
        ...c,
        ...(await this.api.post(`compliance/cases/${c.id}`, {
          status,
          note: this.note,
          assignee: status === 'investigating' ? this.access()!.user : undefined
        }))
      });
      this.note = '';
    }, 'Case updated.');
  }

  createCase() {
    return this.act(async () => {
      await this.api.post('compliance/cases', { ...this.newCase, clientId: this.newCase.clientId || null });
      this.newCase = { kind: 'transaction', clientId: '', title: '', note: '' };
    }, 'Case opened.');
  }

  reportCase(c: any) {
    this.report = { kind: 'STR', clientId: String(c.clientId ?? ''), caseId: c.id, days: 30, narrative: '' };
    this.selected = TABS.indexOf('reports');
  }
  selected = 0;

  // ---- one-off screening
  screen() {
    this.answer.set(null);
    return this.run(async () => this.answer.set(await this.api.post('compliance/screen', this.person)));
  }

  hits(a: any) {
    return [
      ...a.sanctions.map((h: any) => ({ ...h, kind: 'Sanctions' })),
      ...a.pep.map((h: any) => ({ ...h, kind: 'Politically exposed person' })),
      ...a.adverseMedia.map((h: any) => ({ ...h, kind: 'Adverse media' }))
    ];
  }

  percent(score: number | null): string {
    return score === null || score === undefined ? '' : `${Math.round(score <= 1 ? score * 100 : score)}%`;
  }

  // ---- lists
  async pick(event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    this.upload = {
      ...this.upload,
      csv: await file.text(),
      file: file.name,
      name: this.upload.name || file.name.replace(/\.\w+$/, '')
    };
  }

  uploadList() {
    return this.act(async () => {
      await this.api.post('compliance/watchlists', {
        name: this.upload.name,
        kind: this.upload.kind,
        csv: this.upload.csv
      });
      this.upload = { name: '', kind: 'sanction', csv: '', file: '' };
    }, 'List loaded. Every customer will be screened again.');
  }

  downloadList(source: string) {
    return this.act(
      () => this.api.post('compliance/watchlists/download', { source }),
      'List updated. Every customer will be screened again.'
    );
  }

  removeList(l: any) {
    if (!window.confirm(`Remove "${l.name}"? Customers will no longer be checked against it.`)) return;
    this.act(() => this.api.post(`compliance/watchlists/${l.id}/remove`), 'List removed.');
  }

  // ---- reports to the NFIU
  draft() {
    return this.act(async () => {
      await this.api.post('compliance/reports', this.report);
      this.report = { kind: 'STR', clientId: '', caseId: null, days: 30, narrative: '' };
    }, 'Report drafted. Someone else must approve it.');
  }

  approve(r: any) {
    return this.act(
      () => this.api.post(`compliance/reports/${r.id}/approve`),
      'Report approved. File it on goAML, then enter the reference here.'
    );
  }

  file(r: any) {
    return this.act(
      () => this.api.post(`compliance/reports/${r.id}/file`, { reference: this.reference[r.id] }),
      'Filing recorded.'
    );
  }

  // ---- audit log
  private auditQuery(before?: number): string {
    const q = new URLSearchParams();
    if (this.auditType) q.set('type', this.auditType);
    if (this.auditClient) q.set('clientId', this.auditClient);
    if (before) q.set('before', String(before));
    return q.toString();
  }

  exportAudit() {
    return this.download(`compliance/audit/export?${this.auditQuery()}`);
  }

  older() {
    const seen = this.audit();
    return this.run(async () => {
      const next = await this.api.get(`compliance/audit?${this.auditQuery(seen.events[seen.events.length - 1].seq)}`);
      this.audit.set({ ...next, events: [
          ...seen.events,
          ...next.events
        ] });
    });
  }

  verify() {
    return this.run(async () => this.seal.set(await this.api.get('compliance/audit/verify')));
  }

  words(type: string): string {
    const s = String(type ?? '').replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  text(detail: any): string {
    return Object.entries(detail ?? {})
      .filter(
        ([
          ,
          v
        ]) => v !== null && v !== ''
      )
      .map(
        ([
          k,
          v
        ]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`
      )
      .join('; ');
  }
}
