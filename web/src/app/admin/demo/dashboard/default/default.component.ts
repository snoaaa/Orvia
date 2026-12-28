import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IconDirective, IconService } from '@ant-design/icons-angular';
import {
  FallOutline,
  GiftOutline,
  MessageOutline,
  RiseOutline,
  SettingOutline
} from '@ant-design/icons-angular/icons';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { sessionGrants } from 'src/app/admin/documents/shared/api-permissions.util';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';
import { RagMetricsComponent } from 'src/app/admin/metrics/rag-metrics/rag-metrics.component';
import { AnalyticsChartComponent } from 'src/app/admin/theme/shared/apexchart/analytics-chart/analytics-chart.component';
import { IncomeOverviewChartComponent } from 'src/app/admin/theme/shared/apexchart/income-overview-chart/income-overview-chart.component';
import { MonthlyBarChartComponent } from 'src/app/admin/theme/shared/apexchart/monthly-bar-chart/monthly-bar-chart.component';
import { SalesReportChartComponent } from 'src/app/admin/theme/shared/apexchart/sales-report-chart/sales-report-chart.component';
import { CardComponent } from 'src/app/admin/theme/shared/components/card/card.component';
import { environment } from 'src/environments/environment';

export interface OverviewResponse {
  range: string;
  scope: 'platform' | 'school';
  generatedAt: string;
  users?: {
    total: number;
    active: number;
    invited: number;
    suspended: number;
  };
  schools?: {
    total: number;
    active: number;
    deactivated: number;
  };
  sessions?: {
    active: number;
  };
  documents?: {
    total: number;
    spaces: number;
    processingErrors?: number;
    processingJobs: Record<string, number>;
  };
  spaces?: Array<{
    id: string;
    name: string;
    documents: number;
  }>;
  recent?: Array<{
    seq: number;
    category: string;
    action: string;
    actorRole: string | null;
    entityType: string | null;
    schoolId: string | null;
    schoolName?: string | null;
    at: string;
  }>;
  alerts?: Array<{
    code: string;
    title: string;
    count: number;
    severity: 'danger' | 'warning' | 'primary';
    subtitle: string;
  }>;
}

export interface DashboardStatCard {
  id: string;
  title: string;
  amount: string;
  background: string;
  border: string;
  icon: string;
  percentage: string;
  color: string;
  notePrefix: string;
  noteHighlight: string;
  noteSuffix: string;
}

export interface DashboardActivityRow {
  time: string;
  event: string;
  outcome: string;
  outcomeType: string;
  actorRole: string;
  school: string;
}

export interface DashboardAlertItem {
  background: string;
  icon: string;
  title: string;
  time: string;
  amount: string;
  percentage: string;
}

/**
 * Role-adapted admin dashboard (§4.5 Tableau de bord, Issue #93).
 *
 * Fetches `GET /admin/overview` scoped to the caller:
 *  - Platform admin: global figures across all schools (Schools, Users, Spaces & Documents, Processing & Alerts) + school breakdown column.
 *  - School admin: figures for their school only (Users, Spaces, Documents, Processing Errors & Sessions), with the school breakdown hidden.
 */
@Component({
  selector: 'app-default',
  imports: [
    CommonModule,
    CardComponent,
    IconDirective,
    MonthlyBarChartComponent,
    IncomeOverviewChartComponent,
    AnalyticsChartComponent,
    SalesReportChartComponent,
    RagMetricsComponent,
    RouterLink
  ],
  templateUrl: './default.component.html',
  styleUrls: ['./default.component.scss']
})
export class DefaultComponent implements OnInit {
  private readonly iconService = inject(IconService);
  private readonly http = inject(HttpClient);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly overview = signal<OverviewResponse | null>(null);
  /** The chat assistant section (#130) needs `metrics:view`, like its API. */
  readonly showRagMetrics = computed(() => sessionGrants(this.session, 'metrics:view'));
  readonly loading = signal<boolean>(false);

  /**
   * True when viewing global platform figures; false for a school administrator (#93).
   */
  readonly showSchoolBreakdown = computed<boolean>(() => {
    const data = this.overview();
    if (data) {
      return data.scope === 'platform';
    }
    return this.session.isPlatformAdmin();
  });

  readonly dashboardStats = computed<DashboardStatCard[]>(() => {
    const data = this.overview();
    const isPlatform = this.showSchoolBreakdown();
    const d = this.i18n.dict().dashboard;
    const c = this.i18n.dict().common;
    const loc = this.i18n.dateLocale();

    const totalUsers = data?.users?.total ?? 0;
    const activeUsers = data?.users?.active ?? 0;
    const invitedUsers = data?.users?.invited ?? 0;
    const userActivePct = totalUsers > 0 ? Math.round((activeUsers / totalUsers) * 100) : 0;

    const totalSchools = data?.schools?.total ?? 0;
    const activeSchools = data?.schools?.active ?? 0;
    const deactivatedSchools = data?.schools?.deactivated ?? 0;

    const totalDocs = data?.documents?.total ?? 0;
    const totalSpaces = data?.documents?.spaces ?? 0;
    const jobs = data?.documents?.processingJobs ?? {};
    const processingErrors =
      data?.documents?.processingErrors ?? (jobs['failed'] ?? 0) + (jobs['error'] ?? 0);
    const pendingJobs = (jobs['pending'] ?? 0) + (jobs['ocr'] ?? 0) + (jobs['indexing'] ?? 0);
    const activeSessions = data?.sessions?.active ?? 0;

    const usersCard: DashboardStatCard = {
      id: 'users',
      title: d.usersTitle,
      amount: totalUsers.toLocaleString(loc),
      background: 'bg-light-primary ',
      border: 'border-primary',
      icon: 'rise',
      percentage: this.i18n.format(d.usersPct, { pct: userActivePct }),
      color: 'text-primary',
      notePrefix: this.i18n.format(d.usersPrefix, { count: activeUsers }),
      noteHighlight: this.i18n.format(d.usersHighlight, { count: invitedUsers }),
      noteSuffix: d.usersSuffix
    };

    const schoolsCard: DashboardStatCard = {
      id: 'schools',
      title: d.schoolsTitle,
      amount: totalSchools.toLocaleString(loc),
      background: 'bg-light-primary ',
      border: 'border-primary',
      icon: 'rise',
      percentage: this.i18n.format(d.schoolsPct, { count: activeSchools }),
      color: 'text-primary',
      notePrefix: this.i18n.format(d.schoolsPrefix, { count: activeSchools }),
      noteHighlight: this.i18n.format(d.schoolsHighlight, { count: deactivatedSchools }),
      noteSuffix: ''
    };

    const spacesCard: DashboardStatCard = {
      id: 'spaces',
      title: d.spacesTitle,
      amount: totalSpaces.toLocaleString(loc),
      background: 'bg-light-primary ',
      border: 'border-primary',
      icon: 'rise',
      percentage: isPlatform ? c.allSchools : (this.session.activeSchoolName() ?? c.yourSchool),
      color: 'text-primary',
      notePrefix: this.i18n.format(d.spacesPrefix, { count: totalDocs.toLocaleString(loc) }),
      noteHighlight: this.i18n.format(d.spacesHighlight, { count: totalSpaces }),
      noteSuffix: ''
    };

    const documentsCard: DashboardStatCard = {
      id: 'documents',
      title: d.documentsTitle,
      amount: totalDocs.toLocaleString(loc),
      background: processingErrors > 0 ? 'bg-light-danger ' : 'bg-light-warning ',
      border: processingErrors > 0 ? 'border-danger' : 'border-warning',
      icon: processingErrors > 0 ? 'fall' : 'rise',
      percentage: this.i18n.format(d.documentsPct, { count: totalSpaces }),
      color: processingErrors > 0 ? 'text-danger' : 'text-warning',
      notePrefix: this.i18n.format(d.documentsPrefix, { count: pendingJobs }),
      noteHighlight: this.i18n.format(d.documentsHighlight, { count: processingErrors }),
      noteSuffix: ''
    };

    const errorsAndSessionsCard: DashboardStatCard = {
      id: 'processing-errors',
      title: d.processingErrorsTitle,
      amount: processingErrors.toLocaleString(loc),
      background: processingErrors > 0 ? 'bg-light-danger ' : 'bg-light-warning ',
      border: processingErrors > 0 ? 'border-danger' : 'border-warning',
      icon: processingErrors > 0 ? 'fall' : 'rise',
      percentage: this.i18n.format(d.activeSessionsPct, { count: activeSessions }),
      color: processingErrors > 0 ? 'text-danger' : 'text-warning',
      notePrefix: this.i18n.format(d.pendingJobsPrefix, { count: pendingJobs }),
      noteHighlight: this.i18n.format(d.sessionsHighlight, { count: activeSessions }),
      noteSuffix: d.sessionsSuffix
    };

    if (isPlatform) {
      return [schoolsCard, usersCard, documentsCard, errorsAndSessionsCard];
    }

    // School Admin: hide the Schools breakdown card; show school-scoped Users, Spaces, Documents, Processing Errors
    return [usersCard, spacesCard, documentsCard, errorsAndSessionsCard];
  });

  readonly recentActivity = computed<DashboardActivityRow[]>(() => {
    const recent = this.overview()?.recent;
    if (!recent || recent.length === 0) {
      return [];
    }

    return recent.map((item) => {
      const { label, outcome, outcomeType } = formatAuditAction(item.action, this.i18n);
      const date = new Date(item.at);
      const time = Number.isNaN(date.getTime())
        ? ''
        : date.toLocaleTimeString(this.i18n.dateLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });

      return {
        time,
        event: label,
        outcome,
        outcomeType,
        actorRole: item.actorRole || this.i18n.dict().common.none,
        school: item.schoolName || item.schoolId || this.i18n.dict().dashboard.platformLabel
      };
    });
  });

  readonly securityEvents = computed<DashboardAlertItem[]>(() => {
    const d = this.i18n.dict().dashboard;
    const c = this.i18n.dict().common;
    const alerts = this.overview()?.alerts;
    if (alerts && alerts.length > 0) {
      return alerts.map((a) => ({
        background:
          a.severity === 'danger'
            ? 'text-danger bg-light-danger'
            : a.severity === 'warning'
              ? 'text-warning bg-light-warning'
              : 'text-primary bg-light-primary',
        icon: a.severity === 'danger' ? 'fall' : a.severity === 'warning' ? 'setting' : 'message',
        title: a.title,
        time: a.subtitle,
        amount: a.count.toString(),
        percentage: a.count === 1 ? d.oneAlert : this.i18n.format(d.manyAlerts, { count: a.count })
      }));
    }

    const isPlatform = this.showSchoolBreakdown();
    const scopeLabel = isPlatform
      ? c.allSchools
      : (this.session.activeSchoolName() ?? c.yourSchool);
    return [
      {
        background: 'text-danger bg-light-danger',
        icon: 'fall',
        title: d.failedLoginsTitle,
        time: this.i18n.format(d.failedLoginsSub, { scope: scopeLabel }),
        amount: '0',
        percentage: this.i18n.format(d.manyAlerts, { count: 0 })
      },
      {
        background: 'text-warning bg-light-warning',
        icon: 'setting',
        title: d.accountsLockedTitle,
        time: this.i18n.format(d.accountsLockedSub, { scope: scopeLabel }),
        amount: '0',
        percentage: this.i18n.format(d.manyAlerts, { count: 0 })
      },
      {
        background: 'text-primary bg-light-primary',
        icon: 'message',
        title: d.accessDeniedTitle,
        time: this.i18n.format(d.accessDeniedSub, { scope: scopeLabel }),
        amount: '0',
        percentage: this.i18n.format(d.manyAlerts, { count: 0 })
      }
    ];
  });

  constructor() {
    this.iconService.addIcon(
      ...[RiseOutline, FallOutline, SettingOutline, GiftOutline, MessageOutline]
    );
  }

  ngOnInit(): void {
    this.loadOverview();
  }

  loadOverview(): void {
    this.loading.set(true);
    this.http.get<OverviewResponse>(`${environment.apiUrl}/admin/overview?range=7d`).subscribe({
      next: (data) => {
        this.overview.set(data);
        this.loading.set(false);
      },
      error: () => {
        this.loading.set(false);
      }
    });
  }
}

function formatAuditAction(
  action: string,
  i18n: I18nService
): {
  label: string;
  outcome: string;
  outcomeType: string;
} {
  const d = i18n.dict().dashboard;
  switch (action) {
    case 'login_success':
      return { label: d.actionLoginSuccess, outcome: d.outcomeSuccess, outcomeType: 'bg-success' };
    case 'login_failure':
      return { label: d.actionLoginFailure, outcome: d.outcomeFailed, outcomeType: 'bg-danger' };
    case 'account_locked':
      return { label: d.actionAccountLocked, outcome: d.outcomeFailed, outcomeType: 'bg-danger' };
    case 'access_denied':
      return { label: d.actionAccessDenied, outcome: d.outcomeFailed, outcomeType: 'bg-danger' };
    case 'session_revoked':
      return { label: d.actionSessionRevoked, outcome: d.outcomeWarning, outcomeType: 'bg-warning' };
    case 'user_suspended':
      return { label: d.actionUserSuspended, outcome: d.outcomeWarning, outcomeType: 'bg-warning' };
    case 'user_reactivated':
      return { label: d.actionUserReactivated, outcome: d.outcomeSuccess, outcomeType: 'bg-success' };
    case 'user_invited':
      return { label: d.actionUserInvited, outcome: d.outcomeSuccess, outcomeType: 'bg-success' };
    case 'role_assigned':
      return { label: d.actionRoleAssigned, outcome: d.outcomeSuccess, outcomeType: 'bg-success' };
    case 'password_setup':
      return { label: d.actionPasswordSetup, outcome: d.outcomeSuccess, outcomeType: 'bg-success' };
    default:
      return {
        label: action.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
        outcome: d.outcomeSuccess,
        outcomeType: 'bg-success'
      };
  }
}
