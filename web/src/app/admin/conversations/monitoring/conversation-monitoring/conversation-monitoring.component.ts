import { CommonModule } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { EMPTY, Subject, catchError, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { PortalSessionService } from '../../../identity/services/portal-session.service';
import { SchoolOption } from '../../../documents/spaces/models/space.model';
import { SpaceManagementService } from '../../../documents/spaces/services/space-management.service';
import {
  AnswerReport,
  MonitoredConversation,
  Paginated,
  REPORT_REASON_OPTIONS,
  ReportReason,
  reportReasonLabel
} from '../models/monitoring.model';
import { ConversationMonitoringService } from '../services/conversation-monitoring.service';

export type MonitoringTab = 'conversations' | 'reports';

/** Debounce of the user search box, in milliseconds. */
export const MONITORING_SEARCH_DEBOUNCE_MS = 300;

/** One paginated list of the page, with its own loading state. */
class PagedList<T> {
  readonly items = signal<T[]>([]);
  readonly total = signal(0);
  readonly page = signal(1);
  readonly limit = signal(10);
  readonly totalPages = signal(1);
  readonly loading = signal(true);
  readonly updating = signal(false);
  readonly error = signal('');
  /** Whether the list was loaded at least once (tabs load on first visit). */
  loaded = false;

  show(res: Paginated<T>): void {
    this.items.set(res.data);
    this.total.set(res.total);
    this.page.set(res.page);
    this.limit.set(res.limit);
    this.totalPages.set(res.totalPages || Math.ceil(res.total / res.limit) || 1);
    this.loading.set(false);
    this.updating.set(false);
    this.error.set('');
  }

  fail(message: string): void {
    this.loading.set(false);
    this.updating.set(false);
    this.error.set(message);
  }
}

/**
 * Conversation monitoring (`/admin/conversations`, #129, spec §4.5) for platform and school admins.
 * - Conversations: metadata of every conversation of the admin's scope, filtered by school (platform admins),
 *   user, activity dates and reports; a conversation opens on its reported answers only.
 * - Reported answers: the reports of the scope with their reason, filtered by reason (and school).
 * The API scopes everything: a school admin never gets another school's conversations.
 */
@Component({
  selector: 'app-conversation-monitoring',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, TranslatePipe],
  templateUrl: './conversation-monitoring.component.html',
  styleUrls: ['./conversation-monitoring.component.scss']
})
export class ConversationMonitoringComponent {
  private readonly monitoringService = inject(ConversationMonitoringService);
  private readonly spaceService = inject(SpaceManagementService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly reasonOptions = REPORT_REASON_OPTIONS;

  reasonLabel(reason: string): string {
    return reportReasonLabel(reason, this.i18n.locale());
  }

  readonly tab = signal<MonitoringTab>(
    this.route.snapshot.queryParamMap.get('tab') === 'reports' ? 'reports' : 'conversations'
  );
  /** Schools offered to platform admins in the school filter. */
  readonly schools = signal<SchoolOption[]>([]);

  readonly conversations = new PagedList<MonitoredConversation>();
  readonly schoolFilter = signal('');
  /** What is typed in the user box, and the search the list shows. */
  readonly userInput = signal('');
  readonly userTerm = signal('');
  readonly fromDate = signal('');
  readonly toDate = signal('');
  readonly reportedOnly = signal(false);

  readonly reports = new PagedList<AnswerReport>();
  readonly reasonFilter = signal<ReportReason | ''>('');

  private readonly loadConversations$ = new Subject<void>();
  private readonly loadReports$ = new Subject<void>();
  private searchTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    // switchMap keeps only the answer of the latest request; errors are handled per request.
    this.loadConversations$
      .pipe(
        switchMap(() =>
          this.monitoringService
            .getConversations({
              page: this.conversations.page(),
              limit: this.conversations.limit(),
              schoolId: this.schoolFilter() || undefined,
              user: this.userTerm(),
              from: this.fromDate() || undefined,
              to: this.toDate() || undefined,
              reported: this.reportedOnly() ? true : undefined
            })
            .pipe(
              catchError((error: unknown) => {
                this.conversations.fail(
                  this.monitoringService.errorMessage(
                    error,
                    this.i18n.locale() === 'fr'
                      ? 'Impossible de charger les conversations.'
                      : 'Failed to load the conversations.'
                  )
                );
                return EMPTY;
              })
            )
        ),
        takeUntilDestroyed()
      )
      .subscribe((res) => this.conversations.show(res));

    this.loadReports$
      .pipe(
        switchMap(() =>
          this.monitoringService
            .getReports({
              page: this.reports.page(),
              limit: this.reports.limit(),
              schoolId: this.schoolFilter() || undefined,
              reason: this.reasonFilter() || undefined
            })
            .pipe(
              catchError((error: unknown) => {
                this.reports.fail(
                  this.monitoringService.errorMessage(
                    error,
                    this.i18n.locale() === 'fr'
                      ? 'Impossible de charger les réponses signalées.'
                      : 'Failed to load the reported answers.'
                  )
                );
                return EMPTY;
              })
            )
        ),
        takeUntilDestroyed()
      )
      .subscribe((res) => this.reports.show(res));

    if (this.session.isPlatformAdmin()) {
      this.spaceService
        .getAllSchools()
        .pipe(takeUntilDestroyed())
        .subscribe({
          next: (schools) => this.schools.set(schools),
          error: () => this.schools.set([])
        });
    }

    this.loadTab();
    this.destroyRef.onDestroy(() => clearTimeout(this.searchTimer));
  }

  selectTab(tab: MonitoringTab): void {
    if (tab === this.tab()) return;
    this.tab.set(tab);
    // Kept in the address, so "back" from a conversation returns to the same tab.
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { tab: tab === 'reports' ? 'reports' : null },
      queryParamsHandling: 'merge',
      replaceUrl: true
    });
    this.loadTab();
  }

  // Conversations

  loadConversations(): void {
    clearTimeout(this.searchTimer);
    if (this.userInput() !== this.userTerm()) {
      this.userTerm.set(this.userInput());
      this.conversations.page.set(1);
    }
    this.conversations.loaded = true;
    if (this.conversations.items().length > 0) this.conversations.updating.set(true);
    this.conversations.error.set('');
    this.loadConversations$.next();
  }

  onUserSearch(text: string): void {
    this.userInput.set(text);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      if (this.userInput() !== this.userTerm()) this.loadConversations();
    }, MONITORING_SEARCH_DEBOUNCE_MS);
  }

  onSchoolFilter(schoolId: string): void {
    this.schoolFilter.set(schoolId);
    this.conversations.page.set(1);
    this.reports.page.set(1);
    this.conversations.loaded = false;
    this.reports.loaded = false;
    this.loadTab();
  }

  onFromDate(date: string): void {
    this.fromDate.set(date);
    this.firstConversationPage();
  }

  onToDate(date: string): void {
    this.toDate.set(date);
    this.firstConversationPage();
  }

  onReportedOnly(only: boolean): void {
    this.reportedOnly.set(only);
    this.firstConversationPage();
  }

  /** The "to" date before the "from" date would match nothing: say so instead of an empty list. */
  datesInverted(): boolean {
    return !!this.fromDate() && !!this.toDate() && this.toDate() < this.fromDate();
  }

  hasConversationFilters(): boolean {
    return !!(
      this.userTerm() ||
      this.fromDate() ||
      this.toDate() ||
      this.reportedOnly() ||
      this.schoolFilter()
    );
  }

  clearConversationFilters(): void {
    this.userInput.set('');
    this.userTerm.set('');
    this.fromDate.set('');
    this.toDate.set('');
    this.reportedOnly.set(false);
    if (this.schoolFilter()) {
      this.onSchoolFilter('');
      return;
    }
    this.firstConversationPage();
  }

  goToConversationPage(page: number): void {
    if (page < 1 || page > this.conversations.totalPages() || page === this.conversations.page())
      return;
    this.conversations.page.set(page);
    this.loadConversations();
  }

  changeConversationPageSize(size: number): void {
    this.conversations.limit.set(size);
    this.firstConversationPage();
  }

  // Reported answers

  loadReports(): void {
    this.reports.loaded = true;
    if (this.reports.items().length > 0) this.reports.updating.set(true);
    this.reports.error.set('');
    this.loadReports$.next();
  }

  onReasonFilter(reason: ReportReason | ''): void {
    this.reasonFilter.set(reason);
    this.reports.page.set(1);
    this.loadReports();
  }

  goToReportPage(page: number): void {
    if (page < 1 || page > this.reports.totalPages() || page === this.reports.page()) return;
    this.reports.page.set(page);
    this.loadReports();
  }

  changeReportPageSize(size: number): void {
    this.reports.limit.set(size);
    this.reports.page.set(1);
    this.loadReports();
  }

  schoolName(schoolId: string | undefined): string {
    if (!schoolId) return '—';
    const known = [...this.schools(), ...this.session.schools()].find((s) => s.id === schoolId);
    return known?.name ?? '—';
  }

  private firstConversationPage(): void {
    this.conversations.page.set(1);
    this.loadConversations();
  }

  /** Loads the open tab the first time it is shown (and after the school filter changed). */
  private loadTab(): void {
    if (this.tab() === 'conversations' && !this.conversations.loaded) this.loadConversations();
    if (this.tab() === 'reports' && !this.reports.loaded) this.loadReports();
  }
}
