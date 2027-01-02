import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, of, switchMap } from 'rxjs';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { I18nService } from '../../../core/i18n/i18n.service';
import { PortalSessionService } from '../../services/portal-session.service';
import { UserEntity } from '../../users/models/user.model';
import { UserManagementService } from '../../users/services/user-management.service';
import { ConfirmationModalComponent } from '../../users/components/confirmation-modal/confirmation-modal.component';
import {
  GROUP_TYPE_OPTIONS,
  GroupEntity,
  GroupMember,
  PaginatedGroupMembers
} from '../models/group.model';
import { GroupManagementService } from '../services/group-management.service';

/**
 * A group and its roster (#56): who is in it, who created it, and what you may do to it.
 *
 * The roster is paginated and searchable on the server. Adding members opens a picker over the users of
 * the group's school (excluding current members via `excludeGroupId`); the API is all-or-nothing there,
 * so one user outside the school refuses the whole selection and the message names them.
 */
@Component({
  selector: 'app-group-members',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, ConfirmationModalComponent],
  templateUrl: './group-members.component.html',
  styleUrls: ['./group-members.component.scss']
})
export class GroupMembersComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly groupService = inject(GroupManagementService);
  private readonly userService = inject(UserManagementService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  statusLabel(status: string): string {
    const low = status.toLowerCase();
    const c = this.i18n.dict().common;
    if (low === 'active') return c.active;
    if (low === 'suspended') return c.suspended;
    if (low === 'invited') return c.invited;
    return status;
  }

  private readonly loadGroupTrigger$ = new Subject<string>();
  private readonly loadMembersTrigger$ = new Subject<void>();
  private readonly loadCandidatesTrigger$ = new Subject<void>();
  private isAdjustingPage = false;

  readonly typeOptions = GROUP_TYPE_OPTIONS;

  readonly groupId = signal<string>('');
  readonly group = signal<GroupEntity | null>(null);
  readonly members = signal<GroupMember[]>([]);
  readonly totalMembers = signal<number>(0);
  readonly addedLast30Days = signal<number>(0);
  readonly currentPage = signal<number>(1);
  readonly pageSize = signal<number>(10);
  readonly totalPages = signal<number>(1);
  readonly searchTerm = signal<string>('');

  readonly isLoading = signal<boolean>(true);
  readonly isRosterLoading = signal<boolean>(false);
  readonly loadError = signal<string>('');
  readonly rosterError = signal<string>('');

  /** The member pending removal. */
  readonly memberToRemove = signal<GroupMember | null>(null);
  readonly isRemoving = signal<boolean>(false);

  // Add-members picker
  readonly isPickerOpen = signal<boolean>(false);
  readonly candidates = signal<UserEntity[]>([]);
  readonly candidateSearch = signal<string>('');
  readonly isCandidatesLoading = signal<boolean>(false);
  readonly selectedUserIds = signal<Set<string>>(new Set());
  readonly isAdding = signal<boolean>(false);
  readonly pickerError = signal<string>('');

  readonly canManageMembers = computed<boolean>(() => this.grantsInGroupSchool('groups:manage_members'));
  readonly canEdit = computed<boolean>(() => this.grantsInGroupSchool('groups:update'));
  /** The picker needs the users list, which is behind `users:read`. */
  readonly canPickUsers = computed<boolean>(
    () => this.canManageMembers() && this.grantsInGroupSchool('users:read')
  );
  readonly selectedCount = computed<number>(() => this.selectedUserIds().size);

  private searchDebounceTimer?: ReturnType<typeof setTimeout>;
  private candidateDebounceTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.searchDebounceTimer) {
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = undefined;
      }
      if (this.candidateDebounceTimer) {
        clearTimeout(this.candidateDebounceTimer);
        this.candidateDebounceTimer = undefined;
      }
    });

    this.loadGroupTrigger$
      .pipe(
        switchMap((id) => {
          this.isLoading.set(true);
          this.loadError.set('');
          return this.groupService.getGroup(id).pipe(
            catchError((error) => {
              this.loadError.set(this.groupService.extractErrorMessage(error, this.i18n.t('errors.groupLoadFailed')));
              this.isLoading.set(false);
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((group) => {
        this.group.set(group);
        this.isLoading.set(false);
      });

    this.loadMembersTrigger$
      .pipe(
        switchMap(() => {
          const id = this.groupId();
          if (!id) return EMPTY;
          if (this.members().length === 0) {
            this.isLoading.set(true);
          } else {
            this.isRosterLoading.set(true);
          }
          this.rosterError.set('');

          return this.groupService
            .getMembers(id, {
              page: this.currentPage(),
              limit: this.pageSize(),
              search: this.searchTerm()
            })
            .pipe(
              catchError((error) => {
                this.isLoading.set(false);
                this.isRosterLoading.set(false);
                this.rosterError.set(
                  this.groupService.extractErrorMessage(error, this.i18n.t('errors.membersLoadFailed'))
                );
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res: PaginatedGroupMembers) => {
        const nextTotalPages = res.totalPages || 1;
        if (!this.isAdjustingPage && res.data.length === 0 && res.total > 0 && res.page > nextTotalPages) {
          this.isAdjustingPage = true;
          this.currentPage.set(nextTotalPages);
          this.loadMembersTrigger$.next();
          return;
        }
        this.isAdjustingPage = false;

        this.members.set(res.data);
        this.totalMembers.set(res.total);
        this.addedLast30Days.set(res.addedLast30Days ?? 0);
        this.currentPage.set(res.page);
        this.pageSize.set(res.limit);
        this.totalPages.set(nextTotalPages);
        this.isLoading.set(false);
        this.isRosterLoading.set(false);
        // The roster is the truth about the count, so the header follows it after an add or a remove.
        this.group.update((group) => (group ? { ...group, memberCount: res.total } : group));
      });

    this.loadCandidatesTrigger$
      .pipe(
        switchMap(() => {
          const group = this.group();
          if (!group) return EMPTY;
          this.isCandidatesLoading.set(true);
          return this.userService
            .getUsers({
              schoolId: group.schoolId,
              excludeGroupId: group.id,
              search: this.candidateSearch(),
              page: 1,
              limit: 25
            })
            .pipe(
              catchError((error) => {
                this.pickerError.set(this.groupService.extractErrorMessage(error, this.i18n.t('errors.usersLoadFailed')));
                this.isCandidatesLoading.set(false);
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res) => {
        const members = new Set(this.members().map((member) => member.userId));
        this.candidates.set(res.data.filter((user) => !members.has(user.id)));
        this.isCandidatesLoading.set(false);
      });
  }

  private grantsInGroupSchool(permission: string): boolean {
    if (!this.session.user()) {
      return this.session.hasPermission(permission);
    }
    const schoolId = this.group()?.schoolId;
    if (!schoolId) {
      return this.session.hasPermission(permission);
    }
    return sessionGrantsInSchool(this.session, schoolId, permission);
  }

  ngOnInit(): void {
    const paramMap$ = this.route.paramMap ?? of(this.route.snapshot.paramMap);
    paramMap$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const id = params.get('id') ?? '';
      if (this.searchDebounceTimer) {
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = undefined;
      }
      if (this.candidateDebounceTimer) {
        clearTimeout(this.candidateDebounceTimer);
        this.candidateDebounceTimer = undefined;
      }

      this.groupId.set(id);
      this.group.set(null);
      this.members.set([]);
      this.totalMembers.set(0);
      this.addedLast30Days.set(0);
      this.currentPage.set(1);
      this.totalPages.set(1);
      this.searchTerm.set('');
      this.loadError.set('');
      this.rosterError.set('');
      this.isPickerOpen.set(false);
      this.candidateSearch.set('');
      this.candidates.set([]);
      this.selectedUserIds.set(new Set());
      this.pickerError.set('');
      this.isAdjustingPage = false;

      if (!id) {
        this.loadError.set(this.i18n.t('errors.noGroupSelected'));
        this.isLoading.set(false);
        return;
      }
      this.loadGroup();
      this.loadMembers();
    });
  }

  loadGroup(): void {
    const id = this.groupId();
    if (!id) return;
    this.loadGroupTrigger$.next(id);
  }

  loadMembers(): void {
    if (!this.groupId()) return;
    this.loadMembersTrigger$.next();
  }

  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    if (this.searchDebounceTimer) clearTimeout(this.searchDebounceTimer);
    this.searchDebounceTimer = setTimeout(() => {
      this.currentPage.set(1);
      this.loadMembers();
    }, 300);
  }

  clearSearch(): void {
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = undefined;
    }
    this.searchTerm.set('');
    this.currentPage.set(1);
    this.loadMembers();
  }

  goToPage(page: number): void {
    if (page < 1 || page > this.totalPages() || page === this.currentPage()) return;
    this.currentPage.set(page);
    this.loadMembers();
  }

  changePageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
    this.loadMembers();
  }

  typeLabel(type: string): string {
    const g = this.i18n.dict().groups;
    if (type === 'class') return g.typeClass;
    if (type === 'department') return g.typeDepartment;
    if (type === 'team') return g.typeTeam;
    return this.typeOptions.find((option) => option.key === type)?.label ?? (type || '—');
  }

  // --- Add members -------------------------------------------------------

  openPicker(): void {
    if (!this.canPickUsers()) return;
    if (this.candidateDebounceTimer) {
      clearTimeout(this.candidateDebounceTimer);
      this.candidateDebounceTimer = undefined;
    }
    this.candidateSearch.set('');
    this.isPickerOpen.set(true);
    this.pickerError.set('');
    this.selectedUserIds.set(new Set());
    this.loadCandidates();
  }

  closePicker(): void {
    if (this.isAdding()) return;
    if (this.candidateDebounceTimer) {
      clearTimeout(this.candidateDebounceTimer);
      this.candidateDebounceTimer = undefined;
    }
    this.isPickerOpen.set(false);
  }

  onCandidateSearchChange(term: string): void {
    this.candidateSearch.set(term);
    if (this.candidateDebounceTimer) clearTimeout(this.candidateDebounceTimer);
    this.candidateDebounceTimer = setTimeout(() => this.loadCandidates(), 300);
  }

  /** Users of the group's school who are not members yet. */
  loadCandidates(): void {
    if (!this.group()) return;
    this.loadCandidatesTrigger$.next();
  }

  isSelected(userId: string): boolean {
    return this.selectedUserIds().has(userId);
  }

  toggleUser(userId: string): void {
    this.selectedUserIds.update((selected) => {
      const next = new Set(selected);
      if (next.has(userId)) {
        next.delete(userId);
      } else {
        next.add(userId);
      }
      return next;
    });
  }

  addSelected(): void {
    const userIds = [...this.selectedUserIds()];
    if (userIds.length === 0 || this.isAdding() || !this.canManageMembers()) return;

    this.isAdding.set(true);
    this.pickerError.set('');
    this.groupService
      .addMembers(this.groupId(), userIds)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isAdding.set(false);
          this.isPickerOpen.set(false);
          this.selectedUserIds.set(new Set());
          const added = this.i18n.t('toasts.membersAddedDesc', {
            count: res.added.length,
            group: this.group()?.name ?? this.i18n.t('toasts.theGroup')
          });
          const skipped =
            res.alreadyMembers.length > 0
              ? ` ${this.i18n.t('toasts.membersSkipped', { count: res.alreadyMembers.length })}`
              : '';
          this.toast.success(this.i18n.t('toasts.membersAdded'), { description: `${added}${skipped}` });
          this.loadMembers();
        },
        error: (error) => {
          this.isAdding.set(false);
          this.pickerError.set(this.groupService.extractErrorMessage(error, this.i18n.t('errors.membersAddFailed')));
        }
      });
  }

  // --- Remove a member ---------------------------------------------------

  openRemoveModal(member: GroupMember): void {
    if (!this.canManageMembers()) return;
    this.memberToRemove.set(member);
  }

  closeRemoveModal(): void {
    if (this.isRemoving()) return;
    this.memberToRemove.set(null);
  }

  confirmRemove(): void {
    const member = this.memberToRemove();
    if (!member || this.isRemoving() || !this.canManageMembers()) return;

    this.isRemoving.set(true);
    this.groupService
      .removeMember(this.groupId(), member.userId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isRemoving.set(false);
          this.memberToRemove.set(null);
          this.toast.success(this.i18n.t('toasts.memberRemoved'), {
            description: this.i18n.t('toasts.memberRemovedDesc', { name: member.fullName })
          });
          // Removing the last row of the last page would leave an empty page, so step back first.
          if (this.members().length === 1 && this.currentPage() > 1) {
            this.currentPage.update((page) => page - 1);
          }
          this.loadMembers();
        },
        error: (error) => {
          this.isRemoving.set(false);
          this.memberToRemove.set(null);
          const message = this.groupService.extractErrorMessage(error, this.i18n.t('errors.memberRemoveFailed'));
          this.rosterError.set(message);
          this.toast.error(this.i18n.t('toasts.removeFailed'), { description: message });
        }
      });
  }
}
