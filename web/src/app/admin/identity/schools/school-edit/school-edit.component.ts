import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AbstractControl, FormBuilder, ReactiveFormsModule, ValidationErrors, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, of, switchMap } from 'rxjs';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { notBlank, trimmedMaxLength } from '../../../documents/shared/form-validators';
import { ConfirmationModalComponent } from '../../users/components/confirmation-modal/confirmation-modal.component';
import { I18nService } from '../../../core/i18n/i18n.service';
import {
  SCHOOL_FEATURE_OPTIONS,
  SCHOOL_SETTING_CONTACT_EMAIL,
  SCHOOL_SETTING_FEATURES,
  SCHOOL_SETTING_MAX_USERS,
  SCHOOL_STATUS_DEACTIVATED,
  SchoolEntity,
  SchoolFeatureKey
} from '../models/school.model';
import { PortalSessionService } from '../../services/portal-session.service';
import { SchoolManagementService } from '../services/school-management.service';

/** One allowed domain: lowercase label with at least one dot, no scheme, path or spaces. */
const DOMAIN_PATTERN = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * Create and edit a school (#54, Section 4.5).
 *
 * One form, two modes: `/admin/schools/new` posts, `/admin/schools/:id/edit` patches. The API decides who
 * may do it (`schools:create` for the platform admin, `schools:update` for a school admin on their own
 * school), and the page shows whatever the backend answers — a duplicate name or a domain another school
 * already owns comes back as a 409 and is shown as-is, next to the field it concerns.
 *
 * Domains are edited as one comma-separated line because that is the API contract (`allowedDomains`);
 * every entry is validated here first so an invalid domain is refused before the round trip.
 *
 * Settings are edited as typed controls — a checkbox per documented feature, a number and an email —
 * instead of a raw JSON box: the JSON placeholder could not show what is actually allowed. Any key the
 * form does not know is kept untouched, so editing a school never drops a setting it does not understand.
 */
@Component({
  selector: 'app-school-edit',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink, ConfirmationModalComponent],
  templateUrl: './school-edit.component.html',
  styleUrls: ['./school-edit.component.scss']
})
export class SchoolEditComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly fb = inject(FormBuilder);
  private readonly schoolService = inject(SchoolManagementService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  /** Trigger stream for loading/reloading a school so rapid route switches cancel stale requests. */
  private readonly loadTrigger$ = new Subject<string>();

  /** The documented capabilities, rendered as one checkbox each. */
  readonly featureOptions = SCHOOL_FEATURE_OPTIONS;
  readonly maxUsersKey = SCHOOL_SETTING_MAX_USERS;
  readonly contactEmailKey = SCHOOL_SETTING_CONTACT_EMAIL;

  readonly schoolId = signal<string | null>(null);
  readonly school = signal<SchoolEntity | null>(null);
  readonly isLoading = signal<boolean>(false);
  readonly isSaving = signal<boolean>(false);
  readonly loadError = signal<string>('');
  readonly submitError = signal<string>('');

  /** Settings keys the form does not edit (`theme`, an older custom key...), posted back unchanged. */
  readonly preservedSettings = signal<Record<string, unknown>>({});
  readonly preservedKeys = computed<string[]>(() => Object.keys(this.preservedSettings()).sort());

  /** Confirmation modal for the platform-only status change. */
  readonly modalAction = signal<'deactivate' | 'reactivate' | null>(null);
  readonly modalLoading = signal<boolean>(false);

  readonly form = this.fb.nonNullable.group({
    name: ['', [notBlank, trimmedMaxLength(191)]],
    allowedDomains: ['', [validateDomainList]],
    maxUsers: this.fb.control<string | number | null>('', [validateMaxUsers]),
    contactEmail: ['', [validateOptionalEmail, trimmedMaxLength(191)]],
    features: this.fb.nonNullable.group({
      rag: [false],
      offline: [false],
      images: [false]
    })
  });

  readonly isEditMode = computed<boolean>(() => this.schoolId() !== null);
  readonly isDeactivated = computed<boolean>(
    () => (this.school()?.status ?? '').toLowerCase() === SCHOOL_STATUS_DEACTIVATED
  );

  /** `schools:delete`: create, deactivate and reactivate stay platform-only in the API. */
  readonly canChangeStatus = computed<boolean>(
    () => this.session.hasPermission('schools:delete') && this.isEditMode()
  );

  /** `schools:create`: the "new school" form is a platform-admin screen. */
  readonly canCreate = computed<boolean>(() => this.session.hasPermission('schools:create'));

  /** `schools:create` in create mode; per-school `schools:update` in edit mode. */
  readonly canSave = computed<boolean>(() => {
    const id = this.schoolId();
    if (!id) return this.canCreate();
    if (!this.session.user()) {
      return this.session.hasPermission('schools:update');
    }
    return sessionGrantsInSchool(this.session, id, 'schools:update');
  });

  constructor() {
    this.loadTrigger$
      .pipe(
        switchMap((id) => {
          this.isLoading.set(true);
          this.loadError.set('');
          return this.schoolService.getSchoolById(id).pipe(
            catchError((error) => {
              this.loadError.set(
                this.schoolService.extractErrorMessage(
                  error,
                  this.i18n.locale() === 'fr'
                    ? 'Impossible de charger cette école.'
                    : 'Failed to load this school.'
                )
              );
              this.isLoading.set(false);
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((school) => {
        this.school.set(school);
        const settings = (school.settings ?? {}) as Record<string, unknown>;
        this.form.patchValue(
          {
            name: school.name,
            allowedDomains: (school.domains ?? []).join(', '),
            maxUsers:
              typeof settings[this.maxUsersKey] === 'number'
                ? String(settings[this.maxUsersKey])
                : '',
            contactEmail:
              typeof settings[this.contactEmailKey] === 'string'
                ? String(settings[this.contactEmailKey])
                : '',
            features: this.readFeatures(settings)
          },
          { emitEvent: false }
        );
        this.preservedSettings.set(this.unknownSettings(settings));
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
      if (!id) {
        // Create mode: clear any previous school state.
        this.schoolId.set(null);
        this.school.set(null);
        this.preservedSettings.set({});
        this.loadError.set('');
        this.isLoading.set(false);
        this.form.reset(
          {
            name: '',
            allowedDomains: '',
            maxUsers: '',
            contactEmail: '',
            features: { rag: false, offline: false, images: false }
          },
          { emitEvent: false }
        );
        return;
      }
      this.schoolId.set(id);
      this.school.set(null);
      this.preservedSettings.set({});
      this.loadSchool(id);
    });
  }

  loadSchool(id: string): void {
    this.loadTrigger$.next(id);
  }

  /** Trimmed name, and the domains the line actually holds (comma and space separated, deduplicated). */
  domainList(): string[] {
    return parseDomainEntries(this.form.controls.allowedDomains.value ?? '');
  }

  fieldError(controlName: 'name' | 'allowedDomains' | 'maxUsers' | 'contactEmail'): string {
    const control = this.form.controls[controlName];
    if (!control.invalid || (!control.touched && !control.dirty)) {
      return '';
    }
    const isFr = this.i18n.locale() === 'fr';
    if (control.hasError('required')) {
      return isFr ? 'Le nom de l’école est requis.' : 'The school name is required.';
    }
    if (control.hasError('maxlength')) {
      return controlName === 'contactEmail'
        ? isFr
          ? 'L’e-mail ne peut pas dépasser 191 caractères.'
          : 'The email cannot be longer than 191 characters.'
        : isFr
          ? 'Le nom ne peut pas dépasser 191 caractères.'
          : 'The name cannot be longer than 191 characters.';
    }
    if (control.hasError('invalidDomains')) {
      const list = (control.getError('invalidDomains') as string[]).join(', ');
      return isFr ? `Ces domaines ne sont pas valides : ${list}.` : `These domains are not valid: ${list}.`;
    }
    if (control.hasError('domainsMaxLength')) {
      return isFr
        ? 'La liste des domaines autorisés ne peut pas dépasser 1000 caractères.'
        : 'The allowed domains list cannot be longer than 1000 characters.';
    }
    if (control.hasError('integer')) {
      return isFr ? 'La limite d’utilisateurs doit être un nombre entier.' : 'The user limit must be a whole number.';
    }
    if (control.hasError('min')) {
      return isFr ? 'La limite d’utilisateurs doit être d’au moins 1.' : 'The user limit must be at least 1.';
    }
    if (control.hasError('max')) {
      return isFr ? 'Cette limite d’utilisateurs est trop élevée.' : 'That user limit is too large.';
    }
    if (control.hasError('email')) {
      return isFr
        ? 'Saisissez une adresse e-mail valide, par exemple admin@ecole.fr.'
        : 'Enter a valid email address, for example admin@school.edu.';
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

    this.isSaving.set(true);
    this.submitError.set('');

    const settings = this.buildSettings();
    const payload = {
      name: this.form.controls.name.value.trim(),
      allowedDomains: this.domainList().join(','),
      settings
    };
    const id = this.schoolId();

    // On an edit, an untouched settings block is left out of the PATCH: the API keeps it as it is and the
    // audit trail does not report a settings change that did not happen.
    const body = id && this.settingsUnchanged(settings) ? { ...payload, settings: undefined } : payload;
    const request$ = id
      ? this.schoolService.updateSchool(id, body)
      : this.schoolService.createSchool(payload);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (school) => {
        this.isSaving.set(false);
        const title = id
          ? isFr
            ? 'École enregistrée'
            : 'School saved'
          : isFr
            ? 'École créée'
            : 'School created';
        const statusText =
          school.status === 'active'
            ? this.i18n.t('common.active').toLowerCase()
            : school.status === 'deactivated'
              ? this.i18n.t('common.deactivated').toLowerCase()
              : school.status;
        this.toast.success(title, {
          description: isFr ? `${school.name} est ${statusText}.` : `${school.name} is ${school.status}.`
        });
        // Back to the list, which reloads from the API, so the change is visible immediately.
        void this.router.navigate(['/admin/schools']);
      },
      error: (error) => {
        this.isSaving.set(false);
        const message = this.schoolService.extractErrorMessage(
          error,
          isFr ? 'Impossible d’enregistrer l’école.' : 'The school could not be saved.'
        );
        this.submitError.set(message);
        this.toast.error(isFr ? 'Échec de l’enregistrement' : 'Save failed', { description: message });
      }
    });
  }

  cancel(): void {
    void this.router.navigate(['/admin/schools']);
  }

  openStatusModal(action: 'deactivate' | 'reactivate'): void {
    if (!this.canChangeStatus()) return;
    this.modalAction.set(action);
  }

  closeModal(): void {
    if (this.modalLoading()) return;
    this.modalAction.set(null);
  }

  confirmStatusChange(): void {
    const school = this.school();
    const action = this.modalAction();
    if (!school || !action || this.modalLoading() || !this.canChangeStatus()) return;

    const isFr = this.i18n.locale() === 'fr';
    this.modalLoading.set(true);
    const request$ =
      action === 'deactivate'
        ? this.schoolService.deactivateSchool(school.id)
        : this.schoolService.reactivateSchool(school.id);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (updated) => {
        this.school.set(updated);
        this.modalLoading.set(false);
        this.modalAction.set(null);
        this.toast.success(
          action === 'deactivate'
            ? isFr
              ? 'École désactivée'
              : 'School deactivated'
            : isFr
              ? 'École réactivée'
              : 'School reactivated',
          {
            description:
              action === 'deactivate'
                ? isFr
                  ? `${updated.name} ne peut plus se connecter. Ses données sont conservées.`
                  : `${updated.name} can no longer sign in. Its data is kept.`
                : isFr
                  ? `${updated.name} peut de nouveau se connecter.`
                  : `${updated.name} can sign in again.`
          }
        );
      },
      error: (error) => {
        this.modalLoading.set(false);
        this.modalAction.set(null);
        const message = this.schoolService.extractErrorMessage(
          error,
          isFr ? 'Impossible de modifier le statut.' : 'The status could not be changed.'
        );
        this.submitError.set(message);
        this.toast.error(isFr ? 'Échec du changement de statut' : 'Status change failed', { description: message });
      }
    });
  }

  /** The features stored on the school, as the checkbox group the form uses. */
  private readFeatures(settings: Record<string, unknown>): Record<SchoolFeatureKey, boolean> {
    const selected = Array.isArray(settings[SCHOOL_SETTING_FEATURES])
      ? (settings[SCHOOL_SETTING_FEATURES] as unknown[]).map((entry) => String(entry).toLowerCase())
      : [];
    return {
      rag: selected.includes('rag'),
      offline: selected.includes('offline'),
      images: selected.includes('images')
    };
  }

  /** Everything in `settings` that the form does not edit, kept as it is. */
  private unknownSettings(settings: Record<string, unknown>): Record<string, unknown> {
    const known = new Set<string>([SCHOOL_SETTING_MAX_USERS, SCHOOL_SETTING_CONTACT_EMAIL, SCHOOL_SETTING_FEATURES]);
    return Object.fromEntries(Object.entries(settings).filter(([key]) => !known.has(key)));
  }

  /**
   * `settings` rebuilt from the controls: the chosen features, the user limit and the contact email when
   * they are filled, plus every key the form does not understand (untouched). Empty answers are omitted
   * rather than stored as `null`, so a school with no settings keeps an empty object.
   */
  private buildSettings(): Record<string, unknown> {
    const features = Object.entries(this.form.controls.features.getRawValue())
      .filter(([, enabled]) => enabled)
      .map(([key]) => key);
    const maxUsers = parseMaxUsers(this.form.controls.maxUsers.value);
    const contactEmail = String(this.form.controls.contactEmail.value ?? '').trim();

    return {
      ...this.preservedSettings(),
      ...(maxUsers !== null && Number.isFinite(maxUsers) ? { maxUsers } : {}),
      ...(contactEmail ? { contactEmail } : {}),
      ...(features.length > 0 ? { features } : {})
    };
  }

  /**
   * True when the form's settings match what the school already has, so `PATCH` is not sent a `settings`
   * field at all and editing the name does not record a phantom settings change in the audit trail.
   */
  private settingsUnchanged(next: Record<string, unknown>): boolean {
    const current = (this.school()?.settings ?? {}) as Record<string, unknown>;
    return JSON.stringify(normaliseSettings(next)) === JSON.stringify(normaliseSettings(current));
  }
}

/** Parses deduplicated, trimmed, lowercase domain tokens from comma/whitespace-separated input. */
function parseDomainEntries(raw: string): string[] {
  return [...new Set(
    raw
      .split(/[,\s]+/)
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
  )];
}

/** Parses `<input type="number">` strings/numbers/null safely without `.trim()` on non-strings. */
function parseMaxUsers(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : Number.NaN;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Validates optional integer `maxUsers` within [1, 1_000_000_000]. */
function validateMaxUsers(control: AbstractControl): ValidationErrors | null {
  const parsed = parseMaxUsers(control.value as string | number | null | undefined);
  if (parsed === null) return null;
  if (!Number.isInteger(parsed)) return { integer: true };
  if (parsed < 1) return { min: { min: 1, actual: parsed } };
  if (parsed > 1_000_000_000) return { max: { max: 1_000_000_000, actual: parsed } };
  return null;
}

/** Validates optional trimmed email address, ignoring blank whitespace. */
function validateOptionalEmail(control: AbstractControl): ValidationErrors | null {
  const trimmed = String(control.value ?? '').trim();
  if (!trimmed) return null;
  return Validators.email({ value: trimmed } as AbstractControl);
}

/** Drops `null`/`undefined`/empty-array entries so two semantically equal settings compare equal. */
function normaliseSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(settings)
      .map(([key, value]) => [key, Array.isArray(value) && value.length === 0 ? null : value] as const)
      .filter(([, value]) => value !== null && value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

/** Rejects an `allowedDomains` line holding invalid entries or exceeding the API's 1000-character column limit. */
function validateDomainList(control: AbstractControl): ValidationErrors | null {
  const entries = parseDomainEntries(String(control.value ?? ''));
  const invalid = entries.filter((entry) => !DOMAIN_PATTERN.test(entry));
  if (invalid.length > 0) {
    return { invalidDomains: invalid };
  }
  const normalizedLength = entries.join(',').length;
  if (normalizedLength > 1000) {
    return { domainsMaxLength: { max: 1000, actual: normalizedLength } };
  }
  return null;
}

