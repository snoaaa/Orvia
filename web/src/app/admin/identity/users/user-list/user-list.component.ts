import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { IconDirective, IconService } from '@ant-design/icons-angular';
import { FallOutline, RiseOutline } from '@ant-design/icons-angular/icons';
import { NgbDropdownModule } from '@ng-bootstrap/ng-bootstrap';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, forkJoin, of, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { CardComponent } from '../../../theme/shared/components/card/card.component';
import { PortalSessionService } from '../../services/portal-session.service';
import { ConfirmationModalComponent } from '../components/confirmation-modal/confirmation-modal.component';
import {
  AssignableRoleOption,
  PaginatedUsers,
  SchoolSummaryOption,
  UserEntity,
  UserSchoolAssignment
} from '../models/user.model';
import { UserManagementService } from '../services/user-management.service';
import {
  buildResentSetupLink,
  copyTextToClipboard,
  formatResendInviteDescription
} from '../utils/invite-link.util';

@Component({
  selector: 'app-user-list',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterModule,
    CardComponent,
    IconDirective,
    ConfirmationModalComponent,
    NgbDropdownModule,
    TranslatePipe
  ],
  templateUrl: './user-list.component.html',
  styleUrls: ['./user-list.component.scss']
})
export class UserListComponent implements OnInit {
  private readonly router = inject(Router);
  private readonly userService = inject(UserManagementService);
  private readonly iconService = inject(IconService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  private readonly loadUsersTrigger$ = new Subject<void>();
  private readonly loadCountersTrigger$ = new Subject<void>();
  private isAdjustingPage = false;
  private schoolSyncInitialized = false;
  private searchDebounceTimer?: ReturnType<typeof setTimeout>;
  private successTimer?: ReturnType<typeof setTimeout>;

  // Users data
  readonly users = signal<UserEntity[]>([]);
  readonly totalUsers = signal<number>(0);
  readonly overallTotal = signal<number>(0);
  readonly currentPage = signal<number>(1);
  readonly pageSize = signal<number>(10);
  readonly totalPages = signal<number>(1);

  // Loading states (split to prevent layout jumps/glitches during pagination & tab switching)
  readonly isInitialLoading = signal<boolean>(true);
  readonly isUpdating = signal<boolean>(false);
  readonly isLoading = signal<boolean>(true);

  // Filter state
  readonly searchTerm = signal<string>('');
  readonly selectedStatus = signal<string>('ALL');
  readonly selectedSchoolId = signal<string>('');
  readonly selectedRole = signal<string>('ALL');
  readonly sortBy = signal<'createdAt' | 'email' | 'fullName' | 'status'>('createdAt');
  readonly sortOrder = signal<'asc' | 'desc'>('desc');

  // Filter lookup options (#94)
  readonly schools = signal<SchoolSummaryOption[]>([]);
  readonly rawRoles = signal<AssignableRoleOption[]>([]);

  /**
   * Assignable roles limited to the signed-in administrator's level (#94):
   * school admins never see platform-level roles.
   */
  readonly assignableRoles = computed<AssignableRoleOption[]>(() => {
    const isPlatform = this.session.isPlatformAdmin();
    return this.rawRoles().filter((r) => isPlatform || r.scope !== 'platform');
  });

  // Dashboard counter figures
  readonly activeCount = signal<number>(0);
  readonly suspendedCount = signal<number>(0);
  readonly invitedCount = signal<number>(0);
  readonly resendingUserId = signal<string | null>(null);
  readonly resentSetupLink = signal<{ email: string; link: string } | null>(null);
  readonly copiedSetupLink = signal<boolean>(false);

  // Feedback notifications
  readonly successMessage = signal<string>('');
  readonly errorMessage = signal<string>('');

  // Confirmation modal state
  readonly targetUser = signal<UserEntity | null>(null);
  readonly modalAction = signal<'suspend' | 'reactivate' | null>(null);
  readonly modalLoading = signal<boolean>(false);

  constructor() {
    this.iconService.addIcon(...[RiseOutline, FallOutline]);

    this.destroyRef.onDestroy(() => {
      if (this.searchDebounceTimer) {
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = undefined;
      }
      if (this.successTimer) {
        clearTimeout(this.successTimer);
        this.successTimer = undefined;
      }
    });

    this.loadUsersTrigger$
      .pipe(
        switchMap(() => {
          if (this.users().length === 0) {
            this.isInitialLoading.set(true);
          } else {
            this.isUpdating.set(true);
          }
          this.errorMessage.set('');

          return this.userService
            .getUsers({
              page: this.currentPage(),
              limit: this.pageSize(),
              status: this.selectedStatus(),
              search: this.searchTerm(),
              ...(this.effectiveSchoolId ? { schoolId: this.effectiveSchoolId } : {}),
              ...(this.selectedRole() !== 'ALL' ? { role: this.selectedRole() } : {}),
              sortBy: this.sortBy(),
              sortOrder: this.sortOrder()
            })
            .pipe(
              catchError((error) => {
                this.isInitialLoading.set(false);
                this.isUpdating.set(false);
                this.isLoading.set(false);
                const isFr = this.i18n.locale() === 'fr';
                const msg = this.userService.extractErrorMessage(
                  error,
                  isFr ? 'Impossible de récupérer les utilisateurs.' : 'Failed to retrieve users.'
                );
                this.errorMessage.set(msg);
                this.toast.error(isFr ? 'Impossible de charger les utilisateurs' : 'Failed to load users', {
                  description: msg
                });
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res: PaginatedUsers) => {
        const nextTotalPages = res.totalPages || Math.ceil(res.total / res.limit) || 1;
        if (!this.isAdjustingPage && res.data.length === 0 && res.total > 0 && res.page > nextTotalPages) {
          this.isAdjustingPage = true;
          this.currentPage.set(nextTotalPages);
          this.loadUsersTrigger$.next();
          return;
        }
        this.isAdjustingPage = false;

        this.users.set(res.data);
        this.totalUsers.set(res.total);
        if (this.searchTerm().trim() === '' && this.selectedStatus() === 'ALL' && this.selectedRole() === 'ALL') {
          this.overallTotal.set(res.total);
        }
        this.currentPage.set(res.page);
        this.pageSize.set(res.limit);
        this.totalPages.set(nextTotalPages);
        this.isInitialLoading.set(false);
        this.isUpdating.set(false);
        this.isLoading.set(false);
      });

    this.loadCountersTrigger$
      .pipe(
        switchMap(() => {
          const schoolFilter = this.effectiveSchoolId ? { schoolId: this.effectiveSchoolId } : {};
          return forkJoin({
            active: this.userService.getUsers({ ...schoolFilter, status: 'ACTIVE', limit: 1 }).pipe(catchError(() => of(null))),
            suspended: this.userService
              .getUsers({ ...schoolFilter, status: 'SUSPENDED', limit: 1 })
              .pipe(catchError(() => of(null))),
            invited: this.userService.getUsers({ ...schoolFilter, status: 'INVITED', limit: 1 }).pipe(catchError(() => of(null)))
          });
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe(({ active, suspended, invited }) => {
        if (active) this.activeCount.set(active.total);
        if (suspended) this.suspendedCount.set(suspended.total);
        if (invited) this.invitedCount.set(invited.total);
      });

    effect(() => {
      this.session.activeSchoolId();
      if (!this.schoolSyncInitialized) {
        this.schoolSyncInitialized = true;
        return;
      }
      if (!this.session.isPlatformAdmin()) {
        this.selectedRole.set('ALL');
        this.currentPage.set(1);
        this.loadFilterLookups();
        this.loadUsers();
        this.loadCounters();
      }
    });
  }

  ngOnInit(): void {
    this.loadFilterLookups();
    this.loadUsers();
    this.loadCounters();
  }

  loadFilterLookups(): void {
    const activeSchool = this.effectiveSchoolId;

    if (typeof this.userService.getAssignableRoles === 'function') {
      this.userService
        .getAssignableRoles(activeSchool)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (roles) => this.rawRoles.set(roles),
          error: () => {}
        });
    }

    if (this.session.isPlatformAdmin() && typeof this.userService.getSchools === 'function') {
      this.userService
        .getSchools()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (schools) => this.schools.set(schools),
          error: () => {}
        });
    }
  }

  /** Effective schoolId filter: fixed to the school admin's school, or selectable for platform admin. */
  get effectiveSchoolId(): string | undefined {
    if (!this.session.isPlatformAdmin()) {
      return this.session.activeSchoolId() ?? undefined;
    }
    return this.selectedSchoolId() || undefined;
  }

  loadUsers(): void {
    this.loadUsersTrigger$.next();
  }

  loadCounters(): void {
    this.loadCountersTrigger$.next();
  }

  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
    }
    this.searchDebounceTimer = setTimeout(() => {
      this.currentPage.set(1);
      this.loadUsers();
    }, 300);
  }

  clearSearch(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.currentPage.set(1);
    this.loadUsers();
  }

  setStatusFilter(status: string): void {
    if (this.selectedStatus() === status) return;
    this.selectedStatus.set(status);
    this.currentPage.set(1);
    this.loadUsers();
  }

  onSchoolFilterChange(schoolId: string): void {
    this.selectedSchoolId.set(schoolId);
    this.currentPage.set(1);
    this.loadFilterLookups();
    this.loadUsers();
    this.loadCounters();
  }

  onRoleFilterChange(role: string): void {
    this.selectedRole.set(role || 'ALL');
    this.currentPage.set(1);
    this.loadUsers();
  }

  /** True when at least one filter differs from its default, so the reset control is worth showing. */
  readonly hasActiveFilters = computed<boolean>(
    () =>
      this.searchTerm().trim() !== '' ||
      this.selectedStatus() !== 'ALL' ||
      this.selectedRole() !== 'ALL' ||
      this.selectedSchoolId().trim() !== ''
  );

  /** `users:invite`: shows the "Invite user" button that opens the form of #58. */
  readonly canInvite = computed<boolean>(() => this.session.hasPermission('users:invite'));

  /**
   * Puts every filter back to its default and reloads (#57: "filters can be combined and reset").
   * Sorting is left alone: it is not a filter, and resetting it would hide the column the user picked.
   */
  resetFilters(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.selectedStatus.set('ALL');
    this.selectedRole.set('ALL');
    this.selectedSchoolId.set('');
    this.currentPage.set(1);
    this.loadFilterLookups();
    this.loadUsers();
    this.loadCounters();
  }

  toggleSort(column: 'createdAt' | 'email' | 'fullName' | 'status'): void {
    if (this.sortBy() === column) {
      this.sortOrder.set(this.sortOrder() === 'asc' ? 'desc' : 'asc');
    } else {
      this.sortBy.set(column);
      this.sortOrder.set('asc');
    }
    this.currentPage.set(1);
    this.loadUsers();
  }

  goToPage(page: number): void {
    if (page < 1 || page > this.totalPages() || page === this.currentPage()) return;
    this.currentPage.set(page);
    this.loadUsers();
  }

  changePageSize(newSize: number): void {
    this.pageSize.set(newSize);
    this.currentPage.set(1);
    this.loadUsers();
  }

  getAssignmentRoleName(a: UserSchoolAssignment): string {
    if (!a.role) return '';
    return typeof a.role === 'string' ? a.role : a.role.name;
  }

  getAssignmentSchoolName(a: UserSchoolAssignment): string {
    return a.schoolName || a.school?.name || '';
  }

  /**
   * Deduplicated school names for the user table column, placing the active/filtered school first
   * so multi-school users immediately reflect the current scope.
   */
  getUserSchoolNames(user: UserEntity): string {
    const assignments = user.assignments ?? [];
    const uniqueNames: string[] = [];
    const activeSchoolId = this.effectiveSchoolId;

    if (activeSchoolId) {
      for (const assignment of assignments) {
        if (assignment.schoolId !== activeSchoolId) continue;
        const name = this.getAssignmentSchoolName(assignment).trim();
        if (name && !uniqueNames.includes(name)) {
          uniqueNames.push(name);
        }
      }
    }

    for (const assignment of assignments) {
      const name = this.getAssignmentSchoolName(assignment).trim();
      if (name && !uniqueNames.includes(name)) {
        uniqueNames.push(name);
      }
    }

    return uniqueNames.length > 0 ? uniqueNames.join(', ') : '—';
  }

  /**
   * True when the signed-in administrator is allowed to edit/manage `target` (#94):
   * school admins cannot touch platform admins or users outside their school.
   */
  canTouchUser(target: UserEntity): boolean {
    if (this.session.isPlatformAdmin()) return true;

    const assignments = target.assignments ?? [];
    const hasPlatformRole = assignments.some((a) => {
      const roleName = this.getAssignmentRoleName(a).toUpperCase();
      const scope = a.roleScope || (typeof a.role === 'object' ? a.role?.scope : undefined);
      return roleName === 'PLATFORM_ADMIN' || scope === 'platform';
    });
    if (hasPlatformRole) return false;

    const adminSchools = this.session.user()?.schoolIds ?? [];
    if (adminSchools.length > 0 && assignments.length > 0) {
      return assignments.some((a) => adminSchools.includes(a.schoolId));
    }

    return true;
  }

  /** True when the signed-in administrator holds `users:update` for the target user's school(s). */
  canEditUser(target: UserEntity): boolean {
    if (!this.canTouchUser(target)) return false;
    return this.grantsForTarget(target, 'users:update');
  }

  /**
   * True when the signed-in administrator may suspend or reactivate `target` (#94):
   * nobody can suspend their own account, and school admins need `users:suspend` in the target's school.
   */
  canChangeUserStatus(target: UserEntity): boolean {
    if (!this.canTouchUser(target)) return false;
    const currentUserId = this.session.user()?.id;
    if (currentUserId && target.id === currentUserId) return false;
    return this.grantsForTarget(target, 'users:suspend');
  }

  /**
   * True when the signed-in administrator may resend the invitation email to an `INVITED` user.
   */
  canResendInvitation(target: UserEntity): boolean {
    if (target.status !== 'INVITED' || !this.canTouchUser(target)) return false;
    if (this.session.isPlatformAdmin()) return this.session.hasPermission('users:invite');
    const targetSchools = [
      ...new Set((target.assignments ?? []).map((a) => a.schoolId).filter((id): id is string => Boolean(id)))
    ];
    if (targetSchools.length > 0) {
      return targetSchools.every((schoolId) => sessionGrantsInSchool(this.session, schoolId, 'users:invite'));
    }
    return this.grantsForTarget(target, 'users:invite');
  }

  resendInvitation(user: UserEntity, event: Event): void {
    event.stopPropagation();
    if (!this.canResendInvitation(user) || this.resendingUserId() !== null) return;
    this.resendingUserId.set(user.id);
    this.errorMessage.set('');
    this.resentSetupLink.set(null);
    this.copiedSetupLink.set(false);
    const t = this.i18n.dict().users;

    this.userService
      .resendInvitation(user.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedUser) => {
          this.resendingUserId.set(null);
          this.updateUserInList(updatedUser);
          this.resentSetupLink.set(buildResentSetupLink(updatedUser));
          this.toast.success(t.resendInviteSuccessTitle, {
            description: formatResendInviteDescription(updatedUser, this.i18n)
          });
        },
        error: (error) => {
          this.resendingUserId.set(null);
          const msg = this.userService.extractErrorMessage(error, t.resendInviteErrorTitle);
          this.errorMessage.set(msg);
          this.toast.error(t.resendInviteErrorTitle, { description: msg });
        }
      });
  }

  copyResentSetupLink(): void {
    copyTextToClipboard(this.resentSetupLink()?.link, (copied) => this.copiedSetupLink.set(copied));
  }

  dismissResentSetupLink(): void {
    this.resentSetupLink.set(null);
    this.copiedSetupLink.set(false);
  }

  private grantsForTarget(target: UserEntity, permission: string): boolean {
    if (!this.session.user() || this.session.isPlatformAdmin()) {
      return this.session.hasPermission(permission);
    }
    const targetSchools = [
      ...new Set((target.assignments ?? []).map((a) => a.schoolId).filter((id): id is string => Boolean(id)))
    ];
    if (targetSchools.length > 0) {
      return targetSchools.some((schoolId) => sessionGrantsInSchool(this.session, schoolId, permission));
    }
    const fallbackSchool = this.effectiveSchoolId ?? this.session.activeSchoolId();
    return sessionGrantsInSchool(this.session, fallbackSchool, permission);
  }

  getStatusLabel(status?: string): string {
    switch (status?.toUpperCase()) {
      case 'ACTIVE':
        return this.i18n.t('common.active');
      case 'SUSPENDED':
        return this.i18n.t('common.suspended');
      case 'INVITED':
        return this.i18n.t('common.invited');
      default:
        return status ?? '';
    }
  }

  getStatusBadgeClass(status?: string): string {
    switch (status?.toUpperCase()) {
      case 'ACTIVE':
        return 'bg-success';
      case 'SUSPENDED':
        return 'bg-danger';
      case 'INVITED':
        return 'bg-warning';
      default:
        return 'bg-secondary';
    }
  }

  openSuspendModal(user: UserEntity, event: Event): void {
    event.stopPropagation();
    if (!this.canChangeUserStatus(user)) return;
    this.targetUser.set(user);
    this.modalAction.set('suspend');
  }

  openReactivateModal(user: UserEntity, event: Event): void {
    event.stopPropagation();
    if (!this.canChangeUserStatus(user)) return;
    this.targetUser.set(user);
    this.modalAction.set('reactivate');
  }

  closeModal(): void {
    if (this.modalLoading()) return;
    this.modalAction.set(null);
    this.targetUser.set(null);
  }

  confirmModalAction(): void {
    const user = this.targetUser();
    const action = this.modalAction();
    if (!user || !action || this.modalLoading() || !this.canChangeUserStatus(user)) return;

    this.modalLoading.set(true);
    this.successMessage.set('');
    this.errorMessage.set('');

    const isFr = this.i18n.locale() === 'fr';
    if (action === 'suspend') {
      this.userService
        .suspendUser(user.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (updatedUser) => {
            this.updateUserInList(updatedUser);
            this.modalLoading.set(false);
            this.closeModal();
            this.successMessage.set(
              isFr ? `Utilisateur ${user.fullName} suspendu avec succès.` : `User ${user.fullName} suspended successfully.`
            );
            this.toast.success(
              isFr ? `Utilisateur ${user.fullName} suspendu` : `User ${user.fullName} suspended`,
              {
                description: isFr
                  ? 'L’accès au compte est bloqué et toutes les sessions actives ont été révoquées.'
                  : 'Account access blocked and all active sessions revoked.'
              }
            );
            this.loadCounters();
            if (this.successTimer) clearTimeout(this.successTimer);
            this.successTimer = setTimeout(() => this.successMessage.set(''), 4000);
          },
          error: (error) => {
            this.modalLoading.set(false);
            this.closeModal();
            const msg = this.userService.extractErrorMessage(
              error,
              isFr ? 'Impossible de suspendre l’utilisateur.' : 'Failed to suspend user.'
            );
            this.errorMessage.set(msg);
            this.toast.error(isFr ? 'Échec de l’action' : 'Action Failed', { description: msg });
          }
        });
    } else {
      this.userService
        .reactivateUser(user.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (updatedUser) => {
            this.updateUserInList(updatedUser);
            this.modalLoading.set(false);
            this.closeModal();
            this.successMessage.set(
              isFr ? `Utilisateur ${user.fullName} réactivé avec succès.` : `User ${user.fullName} reactivated successfully.`
            );
            this.toast.success(
              isFr ? `Utilisateur ${user.fullName} réactivé` : `User ${user.fullName} reactivated`,
              {
                description: isFr ? 'L’accès au compte a été rétabli.' : 'Account access has been restored.'
              }
            );
            this.loadCounters();
            if (this.successTimer) clearTimeout(this.successTimer);
            this.successTimer = setTimeout(() => this.successMessage.set(''), 4000);
          },
          error: (error) => {
            this.modalLoading.set(false);
            this.closeModal();
            const msg = this.userService.extractErrorMessage(
              error,
              isFr ? 'Impossible de réactiver l’utilisateur.' : 'Failed to reactivate user.'
            );
            this.errorMessage.set(msg);
            this.toast.error(isFr ? 'Échec de l’action' : 'Action Failed', { description: msg });
          }
        });
    }
  }

  private updateUserInList(updated: UserEntity): void {
    this.users.update((list) => list.map((u) => (u.id === updated.id ? { ...u, ...updated } : u)));
  }
}
