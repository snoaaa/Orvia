import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgbDropdownModule } from '@ng-bootstrap/ng-bootstrap';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, forkJoin, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { CardComponent } from '../../../theme/shared/components/card/card.component';
import { ConfirmationModalComponent } from '../../users/components/confirmation-modal/confirmation-modal.component';
import { PortalSessionService } from '../../services/portal-session.service';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import {
  PaginatedSchools,
  SCHOOL_STATUS_ACTIVE,
  SCHOOL_STATUS_ALL,
  SCHOOL_STATUS_DEACTIVATED,
  SchoolEntity
} from '../models/school.model';
import { SchoolManagementService } from '../services/school-management.service';

/**
 * School list (#53, Section 4.5): the entry point of school administration.
 *
 * A platform admin reads every school; a school admin only their own (the API does the scoping). The
 * platform-only actions (deactivate / reactivate) are hidden from school admins, who hold `schools:read`
 * and `schools:update` but not `schools:delete`.
 */
@Component({
  selector: 'app-school-list',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, CardComponent, ConfirmationModalComponent, NgbDropdownModule],
  templateUrl: './school-list.component.html',
  styleUrls: ['./school-list.component.scss']
})
export class SchoolListComponent implements OnInit {
  private readonly schoolService = inject(SchoolManagementService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  // Status values shared with the template (`ALL`, `active`, `deactivated`).
  readonly SCHOOL_STATUS_ALL = SCHOOL_STATUS_ALL;
  readonly SCHOOL_STATUS_ACTIVE = SCHOOL_STATUS_ACTIVE;
  readonly SCHOOL_STATUS_DEACTIVATED = SCHOOL_STATUS_DEACTIVATED;

  // Table data
  readonly schools = signal<SchoolEntity[]>([]);
  readonly totalSchools = signal<number>(0);
  readonly currentPage = signal<number>(1);
  readonly pageSize = signal<number>(10);
  readonly totalPages = signal<number>(1);

  // Loading states (split so the table does not jump while paging or filtering)
  readonly isInitialLoading = signal<boolean>(true);
  readonly isUpdating = signal<boolean>(false);

  // Filters
  readonly searchTerm = signal<string>('');
  readonly selectedStatus = signal<string>(SCHOOL_STATUS_ALL);

  // Counters for the summary cards (unfiltered platform/assigned totals)
  readonly activeCount = signal<number>(0);
  readonly deactivatedCount = signal<number>(0);
  readonly overallTotal = computed<number>(() => this.activeCount() + this.deactivatedCount());

  // Feedback
  readonly errorMessage = signal<string>('');

  // Confirmation modal
  readonly targetSchool = signal<SchoolEntity | null>(null);
  readonly modalAction = signal<'deactivate' | 'reactivate' | null>(null);
  readonly modalLoading = signal<boolean>(false);

  /** Platform-only, exactly like `PATCH /schools/{id}/deactivate|reactivate` (`schools:delete`). */
  readonly canChangeStatus = computed<boolean>(() => this.session.hasPermission('schools:delete'));

  /** `schools:update` (`PATCH /schools/{id}`): the platform admin, or a school admin on their own school. */
  readonly canEdit = computed<boolean>(() => this.session.hasPermission('schools:update'));

  /** `POST /schools` is platform-only (`schools:create`), so the "New school" button is too (#54). */
  readonly canCreate = computed<boolean>(() => this.session.hasPermission('schools:create'));

  /** School admins read their own school(s) only: the badge makes that explicit. */
  readonly scopedSchoolName = computed<string | null>(() => {
    if (this.session.isPlatformAdmin()) return null;
    const schools = this.session.schools();
    if (schools.length > 1) {
      return this.i18n.t('toasts.allAssignedSchools', { count: schools.length });
    }
    return this.session.activeSchoolName();
  });

  canEditSchool(schoolId: string): boolean {
    return sessionGrantsInSchool(this.session, schoolId, 'schools:update');
  }

  private readonly loadTrigger$ = new Subject<void>();
  private readonly countersTrigger$ = new Subject<void>();
  private searchDebounceTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    this.loadTrigger$
      .pipe(
        switchMap(() => {
          if (this.schools().length === 0) {
            this.isInitialLoading.set(true);
          } else {
            this.isUpdating.set(true);
          }
          this.errorMessage.set('');

          return this.schoolService
            .getSchools({
              page: this.currentPage(),
              limit: this.pageSize(),
              status: this.selectedStatus(),
              search: this.searchTerm()
            })
            .pipe(
              catchError((error) => {
                this.isInitialLoading.set(false);
                this.isUpdating.set(false);
                const msg = this.schoolService.extractErrorMessage(error, this.i18n.t('errors.schoolsLoadFailed'));
                this.errorMessage.set(msg);
                this.toast.error(this.i18n.t('toasts.schoolsLoadFailed'), { description: msg });
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res: PaginatedSchools) => {
        const computedTotalPages = res.totalPages || Math.ceil(res.total / res.limit) || 1;
        if (res.data.length === 0 && res.total > 0 && res.page > computedTotalPages) {
          this.currentPage.set(computedTotalPages);
          this.loadSchools();
          return;
        }
        this.schools.set(res.data);
        this.totalSchools.set(res.total);
        this.currentPage.set(res.page);
        this.pageSize.set(res.limit);
        this.totalPages.set(computedTotalPages);
        this.isInitialLoading.set(false);
        this.isUpdating.set(false);
      });

    this.countersTrigger$
      .pipe(
        switchMap(() =>
          forkJoin([
            this.schoolService.getSchools({ status: SCHOOL_STATUS_ACTIVE, limit: 1 }).pipe(catchError(() => EMPTY)),
            this.schoolService.getSchools({ status: SCHOOL_STATUS_DEACTIVATED, limit: 1 }).pipe(catchError(() => EMPTY))
          ])
        ),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe(([activeRes, deactivatedRes]) => {
        this.activeCount.set(activeRes.total);
        this.deactivatedCount.set(deactivatedRes.total);
      });

    this.destroyRef.onDestroy(() => {
      if (this.searchDebounceTimer) {
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = undefined;
      }
    });
  }

  ngOnInit(): void {
    this.loadSchools();
    this.loadCounters();
  }

  loadSchools(): void {
    this.loadTrigger$.next();
  }

  /** `limit: 1` per status: the API returns the filtered `total`, which is all the cards need. */
  loadCounters(): void {
    this.countersTrigger$.next();
  }

  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
    }
    this.searchDebounceTimer = setTimeout(() => {
      this.searchDebounceTimer = undefined;
      this.currentPage.set(1);
      this.loadSchools();
    }, 300);
  }

  clearSearch(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.currentPage.set(1);
    this.loadSchools();
  }

  resetFilters(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.selectedStatus.set(SCHOOL_STATUS_ALL);
    this.currentPage.set(1);
    this.loadSchools();
  }

  setStatusFilter(status: string): void {
    if (this.selectedStatus() === status) return;
    this.selectedStatus.set(status);
    this.currentPage.set(1);
    this.loadSchools();
  }

  goToPage(page: number): void {
    if (page < 1 || page > this.totalPages() || page === this.currentPage()) return;
    this.currentPage.set(page);
    this.loadSchools();
  }

  changePageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
    this.loadSchools();
  }

  isDeactivated(school: SchoolEntity): boolean {
    return (school.status || '').toLowerCase() === SCHOOL_STATUS_DEACTIVATED;
  }

  statusLabel(status?: string): string {
    const low = (status || '').toLowerCase();
    const c = this.i18n.dict().common;
    if (low === 'active') return c.active;
    if (low === 'deactivated') return c.deactivated;
    if (low === 'suspended') return c.suspended;
    if (low === 'invited') return c.invited;
    return status ?? '';
  }

  getStatusBadgeClass(status?: string): string {
    return (status || '').toLowerCase() === SCHOOL_STATUS_ACTIVE ? 'bg-success' : 'bg-danger';
  }

  /** The domains shown in the cell (max 3 chips, the rest summarised by the template). */
  visibleDomains(school: SchoolEntity): string[] {
    return (school.domains ?? []).slice(0, 3);
  }

  /** Domains the school has but the cell does not list as a chip. */
  hiddenDomainCount(school: SchoolEntity): number {
    return Math.max(0, (school.domains ?? []).length - 3);
  }

  openDeactivateModal(school: SchoolEntity, event: Event): void {
    event.stopPropagation();
    this.targetSchool.set(school);
    this.modalAction.set('deactivate');
  }

  openReactivateModal(school: SchoolEntity, event: Event): void {
    event.stopPropagation();
    this.targetSchool.set(school);
    this.modalAction.set('reactivate');
  }

  closeModal(): void {
    if (this.modalLoading()) return;
    this.modalAction.set(null);
    this.targetSchool.set(null);
  }

  confirmModalAction(): void {
    const school = this.targetSchool();
    const action = this.modalAction();
    if (!school || !action || this.modalLoading()) return;

    this.modalLoading.set(true);
    this.errorMessage.set('');

    const request$ =
      action === 'deactivate'
        ? this.schoolService.deactivateSchool(school.id)
        : this.schoolService.reactivateSchool(school.id);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (updated) => {
        this.schools.update((list) => list.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
        this.modalLoading.set(false);
        this.closeModal();
        this.toast.success(this.i18n.t(action === 'deactivate' ? 'toasts.schoolDeactivated' : 'toasts.schoolReactivated'), {
          description:
            this.i18n.t(
              action === 'deactivate' ? 'toasts.schoolDeactivatedDesc' : 'toasts.schoolReactivatedDesc',
              { name: school.name }
            )
        });
        this.loadCounters();
        if (this.selectedStatus() !== SCHOOL_STATUS_ALL) {
          this.loadSchools();
        }
      },
      error: (error) => {
        this.modalLoading.set(false);
        this.closeModal();
        const msg = this.schoolService.extractErrorMessage(error, this.i18n.t('errors.schoolStatusFailed'));
        this.errorMessage.set(msg);
        this.toast.error(this.i18n.t('toasts.actionFailed'), { description: msg });
      }
    });
  }
}
