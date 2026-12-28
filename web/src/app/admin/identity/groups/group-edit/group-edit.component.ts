import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, of, switchMap } from 'rxjs';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { I18nService } from '../../../core/i18n/i18n.service';
import { notBlank, trimmedMaxLength } from '../../../documents/shared/form-validators';
import { SchoolSummaryOption } from '../../users/models/user.model';
import { UserManagementService } from '../../users/services/user-management.service';
import { PortalSessionService } from '../../services/portal-session.service';
import { GROUP_TYPE_OPTIONS, GroupEntity } from '../models/group.model';
import { GroupManagementService } from '../services/group-management.service';

/**
 * Create and edit a group (#56).
 *
 * `/admin/groups/new` posts (`groups:create`), `/admin/groups/:id/edit` patches (`groups:update`). A
 * platform admin (or multi-school admin with `groups:create` in several active schools) picks the school;
 * a single-school admin is fixed to their own school. The name is unique inside the school, so a duplicate
 * comes back as a 409 and is shown as-is.
 */
@Component({
  selector: 'app-group-edit',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink],
  templateUrl: './group-edit.component.html',
  styleUrls: ['./group-edit.component.scss']
})
export class GroupEditComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly fb = inject(FormBuilder);
  private readonly groupService = inject(GroupManagementService);
  private readonly userService = inject(UserManagementService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  groupTypeLabel(key: string): string {
    const g = this.i18n.dict().groups;
    if (key === 'class') return g.typeClass;
    if (key === 'department') return g.typeDepartment;
    if (key === 'team') return g.typeTeam;
    return key;
  }

  private readonly loadTrigger$ = new Subject<string>();

  readonly typeOptions = GROUP_TYPE_OPTIONS;

  readonly groupId = signal<string | null>(null);
  readonly group = signal<GroupEntity | null>(null);
  readonly schools = signal<SchoolSummaryOption[]>([]);
  readonly isLoading = signal<boolean>(false);
  readonly isSaving = signal<boolean>(false);
  readonly loadError = signal<string>('');
  readonly submitError = signal<string>('');

  readonly form = this.fb.nonNullable.group({
    name: ['', [notBlank, trimmedMaxLength(191)]],
    type: ['class', [Validators.required]],
    schoolId: ['', [Validators.required]]
  });

  readonly isEditMode = computed<boolean>(() => this.groupId() !== null);

  /** Active schools the current admin can create groups inside (excludes deactivated schools). */
  readonly selectableSchools = computed<SchoolSummaryOption[]>(() => {
    if (this.session.isPlatformAdmin()) {
      return this.schools().filter((s) => s.status !== 'deactivated');
    }
    return this.session
      .schools()
      .filter(
        (s) =>
          s.status !== 'deactivated' &&
          (!this.session.user() || sessionGrantsInSchool(this.session, s.id, 'groups:create'))
      )
      .map((s) => ({ id: s.id, name: s.name, status: s.status ?? undefined }));
  });

  /** Platform admins or multi-school creators pick a school; single-school admins are pinned. */
  readonly canPickSchool = computed<boolean>(
    () => this.session.isPlatformAdmin() || this.selectableSchools().length > 1
  );

  /** The school a single-school admin is pinned to, shown instead of the select. */
  readonly fixedSchoolName = computed<string>(() => {
    const onlySchool = this.selectableSchools()[0];
    return onlySchool?.name ?? this.session.activeSchoolName() ?? '';
  });

  /** Permission to submit in the current mode & target school. */
  readonly canSave = computed<boolean>(() => {
    if (!this.session.user()) {
      return this.isEditMode()
        ? this.session.hasPermission('groups:update')
        : this.session.hasPermission('groups:create');
    }
    if (this.isEditMode()) {
      const targetSchoolId = this.group()?.schoolId ?? this.session.activeSchoolId();
      return sessionGrantsInSchool(this.session, targetSchoolId, 'groups:update');
    }
    if (this.session.isPlatformAdmin()) {
      return this.session.hasPermission('groups:create');
    }
    const picked = this.form.controls.schoolId.value || this.selectableSchools()[0]?.id || this.session.activeSchoolId();
    return sessionGrantsInSchool(this.session, picked, 'groups:create');
  });

  constructor() {
    this.loadTrigger$
      .pipe(
        switchMap((id) => {
          this.isLoading.set(true);
          this.loadError.set('');
          return this.groupService.getGroup(id).pipe(
            catchError((error) => {
              this.loadError.set(
                this.groupService.extractErrorMessage(
                  error,
                  this.i18n.locale() === 'fr'
                    ? 'Impossible de charger ce groupe.'
                    : 'Failed to load this group.'
                )
              );
              this.isLoading.set(false);
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((group) => {
        this.group.set(group);
        this.form.patchValue(
          { name: group.name, type: group.type, schoolId: group.schoolId },
          { emitEvent: false }
        );
        this.form.markAsPristine();
        this.isLoading.set(false);
      });

    this.form.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (this.submitError()) {
        this.submitError.set('');
      }
    });
  }

  ngOnInit(): void {
    const paramMap$ = this.route.paramMap ?? of(this.route.snapshot.paramMap);
    paramMap$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const id = params.get('id');
      this.submitError.set('');
      this.loadError.set('');

      if (!id) {
        this.groupId.set(null);
        this.group.set(null);
        this.isLoading.set(false);
        this.form.reset({ name: '', type: 'class', schoolId: '' }, { emitEvent: false });

        if (this.session.isPlatformAdmin()) {
          this.userService
            .getSchools()
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (schools) => {
                this.schools.set(schools);
                const firstActive = this.selectableSchools()[0];
                if (firstActive && !this.form.controls.schoolId.value) {
                  this.form.controls.schoolId.setValue(firstActive.id, { emitEvent: false });
                }
              },
              error: () => {}
            });
        } else {
          const allowed = this.selectableSchools();
          const preferred =
            allowed.find((s) => s.id === this.session.activeSchoolId())?.id ??
            allowed[0]?.id ??
            this.session.activeSchoolId();
          if (preferred) {
            this.form.controls.schoolId.setValue(preferred, { emitEvent: false });
          }
        }
        return;
      }

      this.groupId.set(id);
      this.group.set(null);
      this.loadGroup(id);
    });
  }

  loadGroup(id: string): void {
    this.loadTrigger$.next(id);
  }

  fieldError(controlName: 'name' | 'schoolId'): string {
    const control = this.form.controls[controlName];
    if (!control.invalid || (!control.touched && !control.dirty)) return '';
    const isFr = this.i18n.locale() === 'fr';
    if (control.hasError('required')) {
      return controlName === 'schoolId'
        ? isFr
          ? 'Choisissez l’école du groupe.'
          : 'Choose the school of the group.'
        : isFr
          ? 'Le nom du groupe est requis.'
          : 'The group name is required.';
    }
    if (control.hasError('maxlength')) {
      return isFr ? 'Le nom ne peut pas dépasser 191 caractères.' : 'The name cannot be longer than 191 characters.';
    }
    return isFr ? 'Cette valeur n’est pas valide.' : 'This value is not valid.';
  }

  submit(): void {
    if (this.isSaving() || !this.canSave()) return;
    this.form.markAllAsTouched();
    const isFr = this.i18n.locale() === 'fr';

    if (this.form.invalid) {
      this.submitError.set(
        isFr
          ? 'Certains champs sont invalides. Vérifiez les messages ci-dessous.'
          : 'Some fields are invalid. Check the messages below.'
      );
      return;
    }

    const { name, type, schoolId } = this.form.getRawValue();
    this.isSaving.set(true);
    this.submitError.set('');

    const id = this.groupId();
    const request$ = id
      ? this.groupService.updateGroup(id, { name: name.trim(), type })
      : this.groupService.createGroup({ schoolId, name: name.trim(), type });

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (group) => {
        this.isSaving.set(false);
        this.toast.success(
          id
            ? isFr
              ? 'Groupe enregistré'
              : 'Group saved'
            : isFr
              ? 'Groupe créé'
              : 'Group created',
          { description: group.name }
        );
        // Back to the list (which reloads) or to the roster of the group just created.
        void this.router.navigate(id ? ['/admin/groups'] : ['/admin/groups', group.id, 'members']);
      },
      error: (error) => {
        this.isSaving.set(false);
        const message = this.groupService.extractErrorMessage(
          error,
          isFr ? 'Impossible d’enregistrer le groupe.' : 'The group could not be saved.'
        );
        this.submitError.set(message);
        this.toast.error(isFr ? 'Échec de l’enregistrement' : 'Save failed', { description: message });
      }
    });
  }

  cancel(): void {
    void this.router.navigate(['/admin/groups']);
  }
}
