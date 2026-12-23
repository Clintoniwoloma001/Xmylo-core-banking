/**
 * Copyright since 2025 Mifos Initiative
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { AnalyticsDashboardDefinition } from './models/analytics-dashboard.model';

export const GLOBAL_ANALYTICS_DASHBOARD: AnalyticsDashboardDefinition = {
  id: 'global-dashboard',
  titleKey: 'labels.menus.Dashboard',
  // Xmylo: every widget reads real figures. The rural clients count and the branch map were removed: core banking
  // records neither, and the originals were made up.
  widgets: [
    {
      id: 'clients-total',
      titleKey: 'Active customers',
      type: 'metric',
      layout: 'metric',
      adapter: 'client-total',
      icon: 'users',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'loans-total',
      titleKey: 'Active loans',
      type: 'metric',
      layout: 'metric',
      adapter: 'loan-total',
      icon: 'chart-line',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'savings-total',
      titleKey: 'Savings balance',
      type: 'metric',
      layout: 'metric',
      adapter: 'savings-total',
      icon: 'piggy-bank',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'average-loan-size-total',
      titleKey: 'labels.text.Average Loan Size',
      type: 'metric',
      layout: 'metric',
      adapter: 'average-loan-size-total',
      icon: 'file-alt',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'collection-total',
      titleKey: 'Repayments collected',
      type: 'metric',
      layout: 'metric',
      adapter: 'collection-total',
      icon: 'money-bill',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'disbursement-total',
      titleKey: 'Loans paid out',
      type: 'metric',
      layout: 'metric',
      adapter: 'disbursement-total',
      icon: 'money-bill',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'women-borrowers-total',
      titleKey: 'labels.text.Women Borrowers',
      type: 'metric',
      layout: 'metric',
      adapter: 'women-borrowers-total',
      icon: 'users',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'youth-clients-total',
      titleKey: 'Customers aged 18 to 35',
      type: 'metric',
      layout: 'metric',
      adapter: 'youth-clients-total',
      icon: 'user',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'balance-trends',
      titleKey: 'Savings and loan balances',
      type: 'chart',
      layout: 'two-thirds',
      adapter: 'balance-trends',
      icon: 'chart-line',
      chartType: 'line',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'loan-portfolio-distribution',
      titleKey: 'Loans by product',
      type: 'chart',
      layout: 'one-third',
      adapter: 'loan-portfolio-distribution',
      icon: 'chart-pie',
      chartType: 'doughnut',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'client-loan-trends',
      titleKey: 'New customers and loans',
      type: 'chart',
      layout: 'half',
      adapter: 'client-loan-trends',
      icon: 'chart-line',
      chartType: 'bar',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'collection-breakdown',
      titleKey: 'Repayments due and collected',
      type: 'chart',
      layout: 'half',
      adapter: 'collection-breakdown',
      icon: 'money-bill',
      chartType: 'bar',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    },
    {
      id: 'branch-balances',
      titleKey: 'Balances by branch',
      type: 'chart',
      layout: 'wide',
      adapter: 'branch-balances',
      icon: 'chart-line',
      chartType: 'bar',
      visibleTo: {
        permissionsAny: [
          'READ_REPORT',
          'ALL_FUNCTIONS'
        ]
      }
    }
  ]
};
