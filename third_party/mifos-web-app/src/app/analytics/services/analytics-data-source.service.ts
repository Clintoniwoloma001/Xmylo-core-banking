/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

/**
 * Xmylo: rewritten. The original showed random numbers whenever a report was missing, failed or was truly zero. Every
 * figure here comes from the three "Xmylo Dashboard" reports (scripts/reports/reports.sql). A real zero shows as zero,
 * and a failure shows as a failure.
 */
import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, map, of, shareReplay } from 'rxjs';
import { HANDLE_HTTP_ERROR_LOCALLY } from 'app/core/http/error-handler.interceptor';
import {
  AnalyticsChartDataset,
  AnalyticsFilters,
  AnalyticsTimescale,
  AnalyticsWidgetDefinition,
  AnalyticsWidgetState
} from '../models/analytics-dashboard.model';

type Row = Record<string, unknown>;
type Report = 'Totals' | 'Trends' | 'Breakdown';

const BLUE = '#1565c0';
const GREEN = '#2e7d32';
const PALETTE = [
  BLUE,
  '#26a69a',
  '#ffa726',
  '#8e24aa',
  '#ef5350',
  '#78909c',
  '#81c784',
  '#29b6f6'
];

/** Totals shown as they are: widget adapter to report column. */
const TOTALS: Record<string, string> = {
  'client-total': 'clients',
  'loan-total': 'loans',
  'savings-total': 'savings',
  'women-borrowers-total': 'women',
  'youth-clients-total': 'youth',
  'average-loan-size-total': 'average_loan'
};

/** A report that does not hold a number where one is expected is an error, never a zero. */
function amount(row: Row, column: string): number {
  const value = row[column];
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(number)) throw new Error(`Report column ${column} is not a number`);
  return number;
}

@Injectable({ providedIn: 'root' })
export class AnalyticsDataSourceService {
  private http = inject(HttpClient);
  private held = new Map<string, Observable<Row[]>>();

  loadWidget(widget: AnalyticsWidgetDefinition, filters: AnalyticsFilters): Observable<AnalyticsWidgetState> {
    return this.state(widget, filters).pipe(catchError(() => of({ loading: false, empty: true, failed: true })));
  }

  clearCache(): void {
    this.held.clear();
  }

  private state(widget: AnalyticsWidgetDefinition, filters: AnalyticsFilters): Observable<AnalyticsWidgetState> {
    const contextKey = `labels.buttons.${filters.timescale}`;
    const total = TOTALS[widget.adapter];
    if (total) {
      return this.report('Totals', filters).pipe(
        map((rows) => ({ loading: false, empty: false, metricValue: amount(this.only(rows), total) }))
      );
    }
    switch (widget.adapter) {
      case 'collection-total':
      case 'disbursement-total':
        return this.periods(filters).pipe(
          map((rows) => ({
            loading: false,
            empty: false,
            contextKey,
            metricValue: amount(
              rows[rows.length - 1],
              widget.adapter === 'collection-total' ? 'collected' : 'disbursed'
            )
          }))
        );
      case 'client-loan-trends':
        return this.trend(filters, contextKey, true, [
          { labelKey: 'New customers', column: 'clients', color: BLUE },
          { labelKey: 'Loans paid out', column: 'loans', color: GREEN }
        ]);
      case 'collection-breakdown':
        return this.trend(filters, contextKey, true, [
          { labelKey: 'Repayments due', column: 'due', color: '#ffa726' },
          { labelKey: 'Repayments collected', column: 'collected', color: GREEN }
        ]);
      case 'balance-trends':
        return this.trend(filters, contextKey, false, [
          { labelKey: 'Savings balance', column: 'savings', color: GREEN },
          { labelKey: 'Loan principal outstanding', column: 'portfolio', color: BLUE }
        ]);
      case 'loan-portfolio-distribution':
        return this.report('Breakdown', filters).pipe(
          map((rows) => {
            const products = rows.filter((row) => row['kind'] === 'product');
            return this.chart(
              products.map((row) => String(row['name'])),
              [
                {
                  labelKey: 'Loan principal outstanding',
                  data: products.map((row) => amount(row, 'loans')),
                  backgroundColor: products.map((_, i) => PALETTE[i % PALETTE.length]),
                  borderWidth: 1
                }
              ]
            );
          })
        );
      case 'branch-balances':
        return this.report('Breakdown', filters).pipe(
          map((rows) => {
            const branches = rows.filter((row) => row['kind'] === 'branch');
            return this.chart(
              branches.map((row) => String(row['name'])),
              [
                {
                  labelKey: 'Savings balance',
                  data: branches.map((row) => amount(row, 'savings')),
                  backgroundColor: GREEN
                },
                {
                  labelKey: 'Loan principal outstanding',
                  data: branches.map((row) => amount(row, 'loans')),
                  backgroundColor: BLUE
                }
              ]
            );
          })
        );
      default:
        throw new Error(`No data for ${widget.adapter}`);
    }
  }

  private trend(
    filters: AnalyticsFilters,
    contextKey: string,
    addUp: boolean,
    lines: { labelKey: string; column: string; color: string }[]
  ): Observable<AnalyticsWidgetState> {
    return this.periods(filters).pipe(
      map((rows) => {
        const datasets = lines.map((line) => ({
          labelKey: line.labelKey,
          data: rows.map((row) => amount(row, line.column)),
          backgroundColor: line.color,
          borderColor: line.color,
          borderWidth: 2
        }));
        return {
          ...this.chart(
            rows.map((row) => this.label(String(row['starts']), filters.timescale)),
            datasets
          ),
          contextKey,
          // New business adds up over the periods shown; a balance is only ever the latest one.
          details: datasets.map(({ labelKey, data }) => ({
            labelKey,
            value: addUp ? data.reduce((sum, value) => sum + value, 0) : data[data.length - 1]
          }))
        };
      })
    );
  }

  private chart(labels: string[], datasets: AnalyticsChartDataset[]): AnalyticsWidgetState {
    return {
      loading: false,
      empty: datasets.every((set) => set.data.every((value) => value === 0)),
      labels,
      translateLabels: false,
      datasets
    };
  }

  private periods(filters: AnalyticsFilters): Observable<Row[]> {
    return this.report('Trends', filters).pipe(
      map((rows) => {
        const wanted = rows.filter((row) => row['scale'] === filters.timescale.toLowerCase());
        if (!wanted.length) throw new Error('The report has no periods');
        return wanted;
      })
    );
  }

  private only(rows: Row[]): Row {
    if (rows.length !== 1) throw new Error('One row expected');
    return rows[0];
  }

  /** Dates come as YYYY-MM-DD and are read as they stand, whatever the browser's time zone. */
  private label(starts: string, timescale: AnalyticsTimescale): string {
    const date = new Date(`${starts}T00:00:00Z`);
    const show = (options: Intl.DateTimeFormatOptions) =>
      date.toLocaleDateString('en-NG', { ...options, timeZone: 'UTC' });
    if (timescale === 'Year') return starts.slice(0, 4);
    return show(timescale === 'Month' ? { month: 'short', year: '2-digit' } : { day: 'numeric', month: 'short' });
  }

  /** Several widgets share one report, so each is asked for once. A failure is not kept. */
  private report(name: Report, filters: AnalyticsFilters): Observable<Row[]> {
    const key = `${name}:${filters.officeId ?? ''}`;
    let request = this.held.get(key);
    if (!request) {
      let params = new HttpParams().set('genericResultSet', 'false');
      if (filters.officeId != null) params = params.set('R_officeId', filters.officeId);
      request = this.http
        .get<Row[]>(`/runreports/Xmylo Dashboard ${name}`, {
          params,
          context: new HttpContext().set(HANDLE_HTTP_ERROR_LOCALLY, true)
        })
        .pipe(
          map((rows) => {
            if (!Array.isArray(rows)) throw new Error('Rows expected');
            return rows;
          }),
          catchError((error) => {
            this.held.delete(key);
            throw error;
          }),
          shareReplay(1)
        );
      this.held.set(key, request);
    }
    return request;
  }
}
