/** Xmylo: compliance, payments and settlement, and scheduled reports. */
import { Routes } from '@angular/router';
import { Route } from '../core/route/route.service';
import { ComplianceComponent } from './compliance.component';
import { PaymentsComponent } from './payments.component';
import { ScheduledReportsComponent } from './scheduled-reports.component';

export const COMPLIANCE_ROUTES: Routes = [
  Route.withShell([
    { path: '', component: ComplianceComponent, data: { title: 'Compliance', breadcrumb: 'Compliance' } }
  ])
];
export const PAYMENTS_ROUTES: Routes = [
  Route.withShell([{ path: '', component: PaymentsComponent, data: { title: 'Payments', breadcrumb: 'Payments' } }])
];
export const SCHEDULED_REPORTS_ROUTES: Routes = [
  Route.withShell([
    {
      path: '',
      component: ScheduledReportsComponent,
      data: { title: 'Scheduled reports', breadcrumb: 'Scheduled reports' }
    }
  ])
];
