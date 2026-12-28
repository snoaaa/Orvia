import { CommonModule } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { Observable } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { CardComponent } from '../../../theme/shared/components/card/card.component';
import { localizedSpaceLanguage, localizedSpacePrivacy } from '../../shared/doc-i18n.util';
import {
  PortalSchool,
  PortalSessionService
} from '../../../identity/services/portal-session.service';
import { notBlank, trimmedMaxLength } from '../../shared/form-validators';
import {
  CreateSpacePayload,
  DEFAULT_SPACE_LANGUAGE,
  DEFAULT_SPACE_PRIVACY,
  SPACE_DESCRIPTION_MAX_LENGTH,
  SPACE_LANGUAGE_OPTIONS,
  SPACE_NAME_MAX_LENGTH,
  SPACE_PRIVACY_OPTIONS,
  SpaceEntity,
  SpaceFormField,
  SpaceLanguage,
  SpacePrivacy,
  UpdateSpacePayload
} from '../models/space.model';
import { SpaceManagementService } from '../services/space-management.service';
import { schoolsGranting } from '../utils/space-scope.util';

const FIELD_LABELS: Record<SpaceFormField, string> = {
  schoolId: 'School',
  name: 'Name',
  description: 'Description',
  language: 'Main language',
  privacy: 'Privacy'
};

/**
 * Create (`/admin/spaces/new`) or edit (`/admin/spaces/:id/edit`) a space (#113).
 * The school is picked by platform admins, fixed for single-school users and chosen among their
 * schools by staff managing documents in several; it cannot change once the space exists.
 */
@Component({
  selector: 'app-space-edit',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterModule, CardComponent, TranslatePipe],
  templateUrl: './space-edit.component.html',
  styleUrls: ['./space-edit.component.scss']
})
export class SpaceEditComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly fb = inject(FormBuilder);
  private readonly spaceService = inject(SpaceManagementService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  languageOptionLabel(language: string): string {
    return localizedSpaceLanguage(this.i18n, language);
  }

  privacyOptionLabel(privacy: string): string {
    return localizedSpacePrivacy(this.i18n, privacy);
  }

  readonly nameMaxLength = SPACE_NAME_MAX_LENGTH;
  readonly descriptionMaxLength = SPACE_DESCRIPTION_MAX_LENGTH;
  readonly languageOptions = SPACE_LANGUAGE_OPTIONS;
  readonly privacyOptions = SPACE_PRIVACY_OPTIONS;

  readonly spaceId = this.route.snapshot.paramMap.get('id');
  readonly isEditMode = this.spaceId !== null;
  readonly space = signal<SpaceEntity | null>(null);
  readonly isLoading = signal(this.isEditMode);
  readonly loadFailed = signal(false);
  readonly isSaving = signal(false);
  readonly isLoadingSchools = signal(false);
  readonly schoolsLoadError = signal<string | null>(null);
  readonly generalError = signal<string | null>(null);

  /** Schools platform admins can pick from (loaded from the API). */
  private readonly allSchools = signal<PortalSchool[]>([]);

  /** Schools offered in the school field. */
  readonly schoolOptions = computed<PortalSchool[]>(() =>
    this.session.isPlatformAdmin()
      ? this.allSchools()
      : schoolsGranting(this.session.user(), this.session.schools(), 'spaces:create')
  );

  /** The school field is hidden when the user manages a single school (#113). */
  readonly showSchoolField = computed(
    () => this.session.isPlatformAdmin() || this.schoolOptions().length > 1
  );

  readonly form = this.fb.nonNullable.group({
    schoolId: ['', Validators.required],
    name: ['', [notBlank, trimmedMaxLength(SPACE_NAME_MAX_LENGTH)]],
    description: ['', trimmedMaxLength(SPACE_DESCRIPTION_MAX_LENGTH)],
    language: [DEFAULT_SPACE_LANGUAGE as SpaceLanguage, Validators.required],
    privacy: [DEFAULT_SPACE_PRIVACY as SpacePrivacy, Validators.required]
  });

  private readonly formValue = toSignal(this.form.valueChanges, { initialValue: this.form.value });

  readonly descriptionLength = computed(() => (this.formValue().description ?? '').trim().length);

  /** Edit mode: the fields that differ from the stored space (what PATCH sends). */
  readonly changes = computed<UpdateSpacePayload>(() => {
    const space = this.space();
    const value = this.formValue();
    if (!space) return {};
    const changes: UpdateSpacePayload = {};
    const name = (value.name ?? '').trim();
    const description = (value.description ?? '').trim();
    if (name !== space.name) changes.name = name;
    if (description !== (space.description ?? '')) changes.description = description || null;
    if (value.language && value.language !== space.language) changes.language = value.language;
    if (value.privacy && value.privacy !== space.privacy) changes.privacy = value.privacy;
    return changes;
  });

  readonly hasChanges = computed(() => Object.keys(this.changes()).length > 0);

  constructor() {
    // A name already used in one school may be free in another: the API's "name already exists" error
    // (and any other API error on the name) no longer applies once the school changes.
    this.form.controls.schoolId.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.form.controls.name.updateValueAndValidity());

    if (this.session.isPlatformAdmin()) {
      this.loadAllSchools();
    }

    if (this.isEditMode) {
      this.form.controls.schoolId.disable();
      this.loadSpace(this.spaceId as string);
    } else {
      this.presetSchool();
    }
  }

  /** Loads all schools for platform admins; kept separate from `generalError` so submit cannot clear it. */
  loadAllSchools(): void {
    if (this.isLoadingSchools()) return;
    this.isLoadingSchools.set(true);
    this.schoolsLoadError.set(null);
    this.spaceService
      .getAllSchools()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (schools) => {
          this.allSchools.set(schools);
          this.isLoadingSchools.set(false);
          if (!this.isEditMode && !this.form.controls.schoolId.value) {
            this.presetSchool();
          }
        },
        error: () => {
          this.isLoadingSchools.set(false);
          this.schoolsLoadError.set(
            this.i18n.locale() === 'fr'
              ? 'La liste des écoles n’a pas pu être chargée. Veuillez réessayer.'
              : 'The list of schools could not be loaded. Please try again.'
          );
        }
      });
  }

  /** Name of the space's school, shown read-only in edit mode. */
  schoolName(schoolId: string | null | undefined): string {
    if (!schoolId) return '—';
    const known = [...this.allSchools(), ...this.session.schools()].find((s) => s.id === schoolId);
    return known?.name ?? schoolId;
  }

  /** The message to show under a field, once the user has touched it or tried to save. */
  fieldError(field: SpaceFormField): string | null {
    const control = this.form.controls[field];
    if (!control.errors || !(control.touched || control.dirty)) return null;
    const errors = control.errors;
    if (errors['server']) return errors['server'] as string;
    const isFr = this.i18n.locale() === 'fr';
    const labelMap: Record<SpaceFormField, string> = isFr
      ? {
          schoolId: this.i18n.t('spaces.schoolLabel'),
          name: this.i18n.t('spaces.nameLabel'),
          description: this.i18n.t('spaces.descriptionLabel'),
          language: this.i18n.t('spaces.mainLanguageLabel'),
          privacy: this.i18n.t('spaces.privacyLabel')
        }
      : FIELD_LABELS;
    if (errors['required']) {
      return isFr ? `${labelMap[field]} est requis.` : `${labelMap[field]} is required.`;
    }
    if (errors['maxlength']) {
      return isFr
        ? `${labelMap[field]} ne peut pas dépasser ${errors['maxlength'].requiredLength} caractères.`
        : `${labelMap[field]} cannot exceed ${errors['maxlength'].requiredLength} characters.`;
    }
    return isFr ? `${labelMap[field]} n’est pas valide.` : `${labelMap[field]} is not valid.`;
  }

  onSubmit(): void {
    if (this.isSaving() || (!this.isEditMode && this.schoolsLoadError())) return;
    this.generalError.set(null);
    // Errors from the previous API answer are about the values sent then: check the fields again without
    // them, so a stale error never blocks the next try.
    Object.values(this.form.controls).forEach((control) => control.updateValueAndValidity());
    this.form.markAllAsTouched();
    if (this.form.invalid) {
      // A hidden school field cannot be fixed by the user: say why instead.
      if (this.form.controls.schoolId.invalid && !this.showSchoolField()) {
        this.generalError.set(
          this.i18n.locale() === 'fr'
            ? 'Vous ne pouvez créer d’espace dans aucune de vos écoles.'
            : 'You may not create spaces in any of your schools.'
        );
      }
      return;
    }
    if (this.isEditMode && !this.hasChanges()) return;

    this.isSaving.set(true);
    const request: Observable<SpaceEntity> = this.isEditMode
      ? this.spaceService.updateSpace(this.spaceId as string, this.changes())
      : this.spaceService.createSpace(this.createPayload());

    request.subscribe({
      next: (space) => {
        this.isSaving.set(false);
        const isFr = this.i18n.locale() === 'fr';
        this.toast?.success(
          this.isEditMode
            ? isFr
              ? 'Espace mis à jour'
              : 'Space updated'
            : isFr
              ? 'Espace créé'
              : 'Space created',
          {
            description: isFr ? `« ${space.name} » a été enregistré.` : `"${space.name}" was saved.`
          }
        );
        void this.router.navigate(['/admin/spaces']);
      },
      error: (error) => {
        this.isSaving.set(false);
        this.showSaveErrors(error);
      }
    });
  }

  cancel(): void {
    void this.router.navigate(['/admin/spaces']);
  }

  private createPayload(): CreateSpacePayload {
    const value = this.form.getRawValue();
    const description = value.description.trim();
    return {
      schoolId: value.schoolId,
      name: value.name.trim(),
      ...(description ? { description } : {}),
      language: value.language,
      privacy: value.privacy
    };
  }

  private showSaveErrors(error: unknown): void {
    const { fields, general } = this.spaceService.formErrors(error);
    const hidden: string[] = [];
    for (const [field, message] of Object.entries(fields) as [SpaceFormField, string][]) {
      const control = this.form.controls[field];
      if (control.disabled || (field === 'schoolId' && !this.showSchoolField())) {
        hidden.push(message);
        continue;
      }
      control.setErrors({ ...control.errors, server: message });
      control.markAsTouched();
    }
    const messages = [...hidden, ...(general ? [general] : [])];
    this.generalError.set(messages.length > 0 ? messages.join(' ') : null);
  }

  private presetSchool(): void {
    if (this.session.isPlatformAdmin()) {
      this.form.controls.schoolId.setValue(this.session.activeSchoolId() ?? '');
      return;
    }
    const options = this.schoolOptions();
    const active = this.session.activeSchoolId();
    const preset = options.find((s) => s.id === active) ?? options[0];
    this.form.controls.schoolId.setValue(preset?.id ?? '');
  }

  private loadSpace(id: string): void {
    this.spaceService.getSpace(id).subscribe({
      next: (space) => {
        this.space.set(space);
        this.form.reset({
          schoolId: space.schoolId ?? '',
          name: space.name,
          description: space.description ?? '',
          language: space.language,
          privacy: space.privacy
        });
        this.isLoading.set(false);
      },
      error: (error) => {
        this.isLoading.set(false);
        const isFr = this.i18n.locale() === 'fr';
        const message = this.spaceService.errorMessage(
          error,
          isFr ? 'L’espace n’a pas pu être chargé.' : 'The space could not be loaded.'
        );
        if (error?.status === 404) {
          this.toast?.error(isFr ? 'Espace introuvable' : 'Space not found', { description: message });
          void this.router.navigate(['/admin/spaces']);
          return;
        }
        this.loadFailed.set(true);
        this.generalError.set(message);
      }
    });
  }
}
