import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgbDropdownModule } from '@ng-bootstrap/ng-bootstrap';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, switchMap } from 'rxjs';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { I18nService } from '../../../core/i18n/i18n.service';
import { CardComponent } from '../../../theme/shared/components/card/card.component';
import { ConfirmationModalComponent } from '../../users/components/confirmation-modal/confirmation-modal.component';
import { SchoolSummaryOption } from '../../users/models/user.model';
import { UserManagementService } from '../../users/services/user-management.service';
import { PortalSessionService } from '../../services/portal-session.service';
import {
  GROUP_TYPE_ALL,
  GROUP_TYPE_OPTIONS,
  GroupEntity,
  PaginatedGroups
} from '../models/group.model';
import { GroupManagementService } from '../services/group-management.service';

/**
 * Groups list (#56): classes, departments and teams of the admin's schools.
 *
 * Shows who created each group and how many members it has, in the table, and links to the roster and the
 * edit form. Platform admins see every school and can filter by it; school admins and content managers see
 * their own schools only (the API scopes it). The actions follow per-school permissions: read is always
 * there, edit/delete/members only for holders in that school.
 */
@Component({
  selector: 'app-group-list',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, CardComponent, ConfirmationModalComponent, NgbDropdownModule],
  templateUrl: './group-list.component.html',
  styleUrls: ['./group-list.component.scss']
})
export class GroupListComponent implements OnInit {
  private readonly groupService = inject(GroupManagementService);
  private readonly userService = inject(UserManagementService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  private readonly loadTrigger$ = new Subject<void>();
  private searchDebounceTimer?: ReturnType<typeof setTimeout>;
  private isAdjustingPage = false;
  private schoolSyncInitialized = false;

  readonly typeOptions = GROUP_TYPE_OPTIONS;
  readonly GROUP_TYPE_ALL = GROUP_TYPE_ALL;

  readonly groups = signal<GroupEntity[]>([]);
  readonly totalGroups = signal<number>(0);
  readonly overallTotal = signal<number>(0);
  readonly totalMembers = signal<number>(0);
  readonly currentPage = signal<number>(1);
  readonly pageSize = signal<number>(10);
  readonly totalPages = signal<number>(1);

  readonly isInitialLoading = signal<boolean>(true);
  readonly isUpdating = signal<boolean>(false);
  readonly errorMessage = signal<string>('');

  readonly searchTerm = signal<string>('');
  readonly selectedType = signal<string>(GROUP_TYPE_ALL);
  readonly selectedSchoolId = signal<string>('');
  readonly schools = signal<SchoolSummaryOption[]>([]);

  readonly filterSchools = computed<SchoolSummaryOption[]>(() =>
    this.session.isPlatformAdmin()
      ? this.schools()
      : this.session.schools().map((s) => ({ id: s.id, name: s.name, status: s.status ?? undefined }))
  );

  readonly hasActiveFilters = computed<boolean>(
    () =>
      Boolean(this.searchTerm().trim()) ||
      this.selectedType() !== GROUP_TYPE_ALL ||
      Boolean(this.selectedSchoolId())
  );

  /** The group pending deletion, and whether the confirmation is running. */
  readonly groupToDelete = signal<GroupEntity | null>(null);
  readonly isDeleting = signal<boolean>(false);

  readonly canCreate = computed<boolean>(() => this.session.hasPermission('groups:create'));
  readonly canEdit = computed<boolean>(() => this.session.hasPermission('groups:update'));
  readonly canDelete = computed<boolean>(() => this.session.hasPermission('groups:delete'));
  readonly canManageMembers = computed<boolean>(() => this.session.hasPermission('groups:manage_members'));

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.searchDebounceTimer) {
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = undefined;
      }
    });

    this.loadTrigger$
      .pipe(
        switchMap(() => {
          if (this.groups().length === 0) {
            this.isInitialLoading.set(true);
          } else {
            this.isUpdating.set(true);
          }
          this.errorMessage.set('');

          return this.groupService
            .getGroups({
              page: this.currentPage(),
              limit: this.pageSize(),
              search: this.searchTerm(),
              type: this.selectedType(),
              schoolId: this.selectedSchoolId()
            })
            .pipe(
              catchError((error) => {
                this.isInitialLoading.set(false);
                this.isUpdating.set(false);
                const message = this.groupService.extractErrorMessage(error, this.i18n.t('errors.groupsLoadFailed'));
                this.errorMessage.set(message);
                this.toast.error(this.i18n.t('toasts.groupsLoadFailed'), { description: message });
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res: PaginatedGroups) => {
        const nextTotalPages = res.totalPages || 1;
        if (!this.isAdjustingPage && res.data.length === 0 && res.total > 0 && res.page > nextTotalPages) {
          this.isAdjustingPage = true;
          this.currentPage.set(nextTotalPages);
          this.loadTrigger$.next();
          return;
        }
        this.isAdjustingPage = false;

        this.groups.set(res.data);
        this.totalGroups.set(res.total);
        if (!this.hasActiveFilters()) {
          this.overallTotal.set(res.total);
        }
        this.currentPage.set(res.page);
        this.pageSize.set(res.limit);
        this.totalPages.set(nextTotalPages);
        // The member figures come from the page, which is the only place the API reports them.
        this.totalMembers.set(res.data.reduce((sum, group) => sum + (group.memberCount ?? 0), 0));
        this.isInitialLoading.set(false);
        this.isUpdating.set(false);
      });

    effect(() => {
      const activeId = this.session.activeSchoolId();
      if (!this.schoolSyncInitialized) {
        this.schoolSyncInitialized = true;
        return;
      }
      if (!this.session.isPlatformAdmin()) {
        if (this.session.schools().length > 1) {
          this.selectedSchoolId.set(activeId ?? '');
        }
        this.currentPage.set(1);
        this.loadGroups();
      }
    });
  }

  ngOnInit(): void {
    if (!this.session.isPlatformAdmin() && this.session.schools().length > 1) {
      this.selectedSchoolId.set(this.session.activeSchoolId() ?? '');
    }
    this.loadSchools();
    this.loadGroups();
  }

  canEditGroup(schoolId: string): boolean {
    return this.grantsInSchool(schoolId, 'groups:update');
  }

  canDeleteGroup(schoolId: string): boolean {
    return this.grantsInSchool(schoolId, 'groups:delete');
  }

  canManageGroupMembers(schoolId: string): boolean {
    return this.grantsInSchool(schoolId, 'groups:manage_members');
  }

  private grantsInSchool(schoolId: string, permission: string): boolean {
    if (!this.session.user()) {
      return this.session.hasPermission(permission);
    }
    return sessionGrantsInSchool(this.session, schoolId, permission);
  }

  loadGroups(): void {
    this.loadTrigger$.next();
  }

  /** The school filter is loaded from GET /schools for platform admins. */
  loadSchools(): void {
    if (!this.session.isPlatformAdmin()) return;
    this.userService
      .getSchools()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (schools) => this.schools.set(schools),
        error: () => {}
      });
  }

  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    if (this.searchDebounceTimer) clearTimeout(this.searchDebounceTimer);
    this.searchDebounceTimer = setTimeout(() => {
      this.currentPage.set(1);
      this.loadGroups();
    }, 300);
  }

  clearSearch(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.currentPage.set(1);
    this.loadGroups();
  }

  resetFilters(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.selectedType.set(GROUP_TYPE_ALL);
    this.selectedSchoolId.set('');
    this.currentPage.set(1);
    this.loadGroups();
  }

  setTypeFilter(type: string): void {
    if (this.selectedType() === type) return;
    this.selectedType.set(type);
    this.currentPage.set(1);
    this.loadGroups();
  }

  onSchoolFilterChange(schoolId: string): void {
    this.selectedSchoolId.set(schoolId || '');
    this.currentPage.set(1);
    this.loadGroups();
  }

  goToPage(page: number): void {
    if (page < 1 || page > this.totalPages() || page === this.currentPage()) return;
    this.currentPage.set(page);
    this.loadGroups();
  }

  changePageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
    this.loadGroups();
  }

  typeLabel(type: string): string {
    const g = this.i18n.dict().groups;
    if (type === 'class') return g.typeClass;
    if (type === 'department') return g.typeDepartment;
    if (type === 'team') return g.typeTeam;
    return this.typeOptions.find((option) => option.key === type)?.label ?? (type || '—');
  }

  typeIcon(type: string): string {
    return this.typeOptions.find((option) => option.key === type)?.icon ?? 'ti ti-sitemap';
  }

  openDeleteModal(group: GroupEntity, event: Event): void {
    event.stopPropagation();
    if (!this.canDeleteGroup(group.schoolId)) return;
    this.groupToDelete.set(group);
  }

  closeDeleteModal(): void {
    if (this.isDeleting()) return;
    this.groupToDelete.set(null);
  }

  confirmDelete(): void {
    const group = this.groupToDelete();
    if (!group || this.isDeleting() || !this.canDeleteGroup(group.schoolId)) return;

    this.isDeleting.set(true);
    this.groupService
      .deleteGroup(group.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isDeleting.set(false);
          this.groupToDelete.set(null);
          this.toast.success(this.i18n.t('toasts.groupDeleted'), {
            description: this.i18n.t('toasts.groupDeletedDesc', { name: group.name })
          });
          this.loadGroups();
        },
        error: (error) => {
          this.isDeleting.set(false);
          this.groupToDelete.set(null);
          const message = this.groupService.extractErrorMessage(error, this.i18n.t('errors.groupDeleteFailed'));
          this.errorMessage.set(message);
          this.toast.error(this.i18n.t('toasts.deleteFailed'), { description: message });
        }
      });
  }
}
