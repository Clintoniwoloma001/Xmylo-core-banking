/** Xmylo: the dashboard shows what the bank's reports say, or says it has nothing. It never makes a figure up. */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { readFileSync } from 'node:fs';
import { GLOBAL_ANALYTICS_DASHBOARD } from '../global-dashboard.config';
import { AnalyticsWidgetState } from '../models/analytics-dashboard.model';
import { AnalyticsDataSourceService } from './analytics-data-source.service';

const zero = { clients: 0, loans: 0, savings: 0, women: 0, youth: 0, average_loan: 0, to_disburse: 0 };
const period = (scale: string, starts: string, n: number) => ({
  scale,
  starts,
  clients: n,
  loans: n,
  disbursed: n * 100,
  due: n * 10,
  collected: n * 9,
  savings: n * 1000,
  portfolio: n * 500
});

describe('AnalyticsDataSourceService', () => {
  let http: HttpTestingController;
  let states: Record<string, AnalyticsWidgetState>;
  const load = (answers: Record<string, unknown> | null) => {
    states = {};
    const service = TestBed.inject(AnalyticsDataSourceService);
    GLOBAL_ANALYTICS_DASHBOARD.widgets.forEach((w) =>
      service.loadWidget(w, { officeId: 5, timescale: 'Month' }).subscribe((s) => (states[w.id] = s))
    );
    const requests = http.match(() => true);
    expect(requests.map((r) => r.request.urlWithParams).sort()).toEqual(
      [
        'Breakdown',
        'Totals',
        'Trends'
      ].map((n) => `/runreports/Xmylo Dashboard ${n}?genericResultSet=false&R_officeId=5`)
    );
    requests.forEach((r) => {
      const name = r.request.url.split(' ').pop()!;
      if (answers) r.flush(answers[name] as object);
      else r.flush('', { status: 404, statusText: 'x' });
    });
  };
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [
        provideHttpClient(),
        provideHttpClientTesting()
      ] });
    http = TestBed.inject(HttpTestingController);
  });

  it('shows the report figures, asking for each report once', () => {
    load({
      Totals: [{ ...zero, clients: 4, savings: '1106443.07' }],
      Trends: [
        period('day', '2026-12-23', 9),
        period('month', '2026-11-01', 1),
        period('month', '2026-12-01', 2)
      ],
      Breakdown: [
        { kind: 'branch', name: 'Yaba', loans: 5, savings: 7 },
        { kind: 'product', name: 'SME', loans: 5, savings: 0 }
      ]
    });
    expect([
      states['clients-total'].metricValue,
      states['savings-total'].metricValue,
      states['women-borrowers-total'].metricValue
    ]).toEqual([
      4,
      1106443.07,
      0
    ]);
    expect(states['collection-total'].metricValue).toBe(18); // this month only
    expect(states['client-loan-trends'].details!.map((d) => d.value)).toEqual([
      3,
      3
    ]); // new business adds up
    expect(states['balance-trends'].details!.map((d) => d.value)).toEqual([
      2000,
      1000
    ]); // a balance does not
    expect(states['balance-trends'].labels).toHaveLength(2);
    expect(states['loan-portfolio-distribution'].labels).toEqual(['SME']);
  });

  it('shows a real zero as zero', () => {
    load({ Totals: [zero], Trends: [period('month', '2026-12-01', 0)], Breakdown: [] });
    expect(states['clients-total']).toEqual({ loading: false, empty: false, metricValue: 0 });
    expect(states['client-loan-trends'].empty).toBe(true);
    expect(Object.values(states).some((s) => s.failed)).toBe(false);
  });

  it('shows no figure at all when the reports fail or make no sense', () => {
    load(null);
    expect(Object.values(states).every((s) => s.failed && s.metricValue === undefined && !s.datasets)).toBe(true);
    TestBed.inject(AnalyticsDataSourceService).clearCache();
    load({ Totals: [{ clients: null }], Trends: [], Breakdown: 'x' });
    expect(Object.values(states).every((s) => s.failed)).toBe(true);
  });

  it('has no random numbers in it', () => {
    expect(readFileSync(`${__dirname}/analytics-data-source.service.ts`, 'utf8')).not.toContain('Math.random');
  });
});
