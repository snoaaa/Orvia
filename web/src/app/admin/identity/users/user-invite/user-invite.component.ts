import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, firstValueFrom, forkJoin, of, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { notBlank, trimmedMaxLength } from '../../../documents/shared/form-validators';
import { AssignmentService } from '../../assignments/services/assignment.service';
import { GroupOption } from '../../assignments/models/assignment.model';
import { PortalSessionService } from '../../services/portal-session.service';
import { AssignableRoleOption, SchoolSummaryOption, UserEntity } from '../models/user.model';
import { UserManagementService } from '../services/user-management.service';

/** One line of a bulk invitation, as parsed from the CSV or the JSON (single mode does not use it). */
export interface BulkInviteRow {
  /** Line number in the CSV, or index + 1 in the JSON, so the error can point at it. */
  line: number;
  email: string;
  fullName: string;
  role: string;
  groupId: string;
  /** Anything wrong with the row before it is sent; null when it is ready. */
  problem: string | null;
  status: 'pending' | 'created' | 'failed' | 'skipped';
  /** What the API answered for this row (created email, or the refusal). */
  message: string | null;
}

/** What the invitation email says, shown on the confirmation screen (sent copy + manual fallback link). */
export interface InvitationSummary {
  fullName: string;
  email: string;
  role: string;
  schoolName: string;
  groupName: string | null;
  setupLink: string | null;
  expiresAt: string | null;
  /** True when the backend sent the invitation email through the mail provider. */
  emailSent: boolean;
}

/** The columns of the CSV, with what each one holds: the page shows this next to the upload area. */
export const BULK_CSV_COLUMNS = [
  { name: 'email', required: true, description: 'The address to invite; its domain must be allowed by the school.' },
  { name: 'fullName', required: true, description: 'The name shown in the user list (alias: name).' },
  { name: 'role', required: false, description: 'A role of the school, STUDENT by default.' },
  { name: 'groupId', required: false, description: 'A group id of the school; leave empty for no group.' }
] as const;

/** The JSON shape, shown in the placeholder of the JSON box. */
export const BULK_JSON_SAMPLE = `[
  { "email": "jane@school.edu", "fullName": "Jane Doe", "role": "STUDENT" },
  { "email": "sara@school.edu", "fullName": "Sara Benali", "role": "STAFF",
    "groupId": "3f1c2b7e-8a41-4d55-9b60-2c1d0e6f7a12" }
]`;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Invite a user (#58, Section 4.5): how a new person joins the application.
 *
 * The form only offers what the signed-in administrator may actually use: a platform admin picks any
 * school, a school admin is pinned to their own; the roles come from `GET /assignments/assignable-roles`
 * (platform-scoped roles are not offered to a school admin) and the optional group from the groups of the
 * chosen school. The API is the authority on the email domain: an address outside the school's allowed
 * domains comes back as a 400 naming the domain, and that message is shown next to the field.
 *
 * The same page invites in bulk: a CSV with a documented header row, or a JSON array of the same objects
 * (the placeholder shows the schema). Each row is validated locally first, then sent one by one, so a bad
 * row never blocks the others; the table keeps the outcome per row.
 *
 * Delivery is by email by design; the mail transport is still to come, so the page ends on the invitation
 * confirmation instead of sending anything — everything the email will contain is shown there, and an
 * invited administrator gets their one-time setup link to pass on until mail exists.
 */
@Component({
  selector: 'app-user-invite',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink, TranslatePipe],
  templateUrl: './user-invite.component.html',
  styleUrls: ['./user-invite.component.scss']
})
export class UserInviteComponent implements OnInit {
  private readonly router = inject(Router);
  private readonly fb = inject(FormBuilder);
  private readonly userService = inject(UserManagementService);
  private readonly assignmentService = inject(AssignmentService);
  private readonly toast = inject(GoeyToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  private readonly loadLookupsTrigger$ = new Subject<string>();
  private schoolSyncInitialized = false;
  private destroyed = false;

  readonly isLoading = signal<boolean>(true);
  readonly isSaving = signal<boolean>(false);
  readonly submitError = signal<string>('');
  /** The domain refusal, shown on the email field rather than only as a summary (#58). */
  readonly emailError = signal<string>('');
  /** Set once the invitation exists: the confirmation the email will carry. */
  readonly invitation = signal<InvitationSummary | null>(null);
  readonly copied = signal<boolean>(false);

  readonly schools = signal<SchoolSummaryOption[]>([]);
  readonly assignableRoles = signal<AssignableRoleOption[]>([]);
  readonly groups = signal<GroupOption[]>([]);
  readonly isGroupsLoading = signal<boolean>(false);

  // Bulk invitation (#58): the same school and role list as the single form, one row per person.
  readonly csvColumns = BULK_CSV_COLUMNS;
  readonly jsonSample = BULK_JSON_SAMPLE;
  readonly mode = signal<'single' | 'bulk'>('single');
  readonly bulkFormat = signal<'csv' | 'json'>('csv');
  readonly bulkText = signal<string>('');
  readonly bulkRows = signal<BulkInviteRow[]>([]);
  readonly bulkParseError = signal<string>('');
  readonly isBulkRunning = signal<boolean>(false);
  readonly bulkProgress = signal<number>(0);

  /** Rows that would be sent (no problem and not already created) and rows with issues, shown above the preview. */
  readonly bulkReadyCount = computed<number>(
    () => this.bulkRows().filter((row) => row.problem === null && row.status !== 'created').length
  );
  readonly bulkProblemCount = computed<number>(() => this.bulkRows().filter((row) => row.problem !== null).length);
  readonly bulkDoneCount = computed<number>(
    () => this.bulkRows().filter((row) => row.status === 'created' || row.status === 'failed').length
  );

  readonly form = this.fb.nonNullable.group({
    fullName: ['', [notBlank, trimmedMaxLength(100)]],
    email: ['', [Validators.required, Validators.email, Validators.maxLength(254)]],
    schoolId: ['', [Validators.required]],
    role: ['STUDENT', [Validators.required]],
    groupId: ['']
  });

  /** Active schools eligible for invitations (deactivated schools never accept new invitations). */
  readonly selectableSchools = computed<SchoolSummaryOption[]>(() => {
    if (this.session.isPlatformAdmin()) {
      return this.schools().filter((s) => s.status !== 'deactivated');
    }
    return this.session
      .schools()
      .filter(
        (s) =>
          s.status !== 'deactivated' &&
          (!this.session.user() || sessionGrantsInSchool(this.session, s.id, 'users:invite'))
      )
      .map((s) => ({ id: s.id, name: s.name, status: s.status ?? undefined }));
  });

  /** Platform admins or multi-school inviters choose the target school; single-school admins are pinned. */
  readonly canPickSchool = computed<boolean>(
    () => this.session.isPlatformAdmin() || this.selectableSchools().length > 1
  );

  /** The school a single-school admin is pinned to, shown instead of the select. */
  readonly fixedSchoolName = computed<string>(() => {
    const onlySchool = this.selectableSchools()[0];
    return onlySchool?.name ?? this.session.activeSchoolName() ?? '';
  });

  /** True when the signed-in admin holds `users:invite` for the selected/active school. */
  readonly canInvite = computed<boolean>(() => {
    if (!this.session.user()) {
      return this.session.hasPermission('users:invite');
    }
    if (this.session.isPlatformAdmin()) {
      return this.session.hasPermission('users:invite');
    }
    const targetSchool =
      this.form.controls.schoolId.value ||
      this.selectableSchools()[0]?.id ||
      this.session.activeSchoolId();
    return sessionGrantsInSchool(this.session, targetSchool, 'users:invite');
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });
    this.syncSelectControlStates();

    this.loadLookupsTrigger$
      .pipe(
        switchMap((schoolId) => {
          this.isLoading.set(true);
          this.isGroupsLoading.set(true);
          this.syncSelectControlStates();

          const roles$ = this.userService.getAssignableRoles(schoolId).pipe(catchError(() => of([] as AssignableRoleOption[])));
          const groups$ = this.assignmentService.getGroups(schoolId).pipe(catchError(() => of([] as GroupOption[])));

          return forkJoin({ roles: roles$, groups: groups$ });
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe(({ roles, groups }) => {
        // A school admin never sees a platform-scoped role: the API refuses it, so do not offer it.
        const usable = this.session.isPlatformAdmin() ? roles : roles.filter((role) => role.scope !== 'platform');
        this.assignableRoles.set(usable);
        const current = this.form.controls.role.value;
        if (!usable.some((role) => role.name === current)) {
          this.form.controls.role.setValue(usable[0]?.name ?? 'STUDENT', { emitEvent: false });
        }
        this.groups.set(groups);
        this.isLoading.set(false);
        this.isGroupsLoading.set(false);
        this.syncSelectControlStates();
        this.revalidateBulkRows();
      });

    this.form.controls.role.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (this.isPlatformRoleSelected() && this.form.controls.groupId.value) {
        this.form.controls.groupId.setValue('', { emitEvent: false });
      }
      this.syncSelectControlStates();
    });

    this.form.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (this.submitError()) {
        this.submitError.set('');
      }
      if (this.emailError()) {
        this.emailError.set('');
      }
    });

    effect(() => {
      const activeId = this.session.activeSchoolId();
      if (!this.schoolSyncInitialized) {
        this.schoolSyncInitialized = true;
        return;
      }
      if (
        !this.session.isPlatformAdmin() &&
        activeId &&
        activeId !== this.form.controls.schoolId.value &&
        this.selectableSchools().some((s) => s.id === activeId)
      ) {
        this.form.controls.schoolId.setValue(activeId, { emitEvent: false });
        this.form.controls.groupId.setValue('', { emitEvent: false });
        this.groups.set([]);
        this.loadRolesAndGroups(activeId);
      }
    });
  }

  ngOnInit(): void {
    if (this.session.isPlatformAdmin()) {
      this.userService
        .getSchools()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (schools) => {
            this.schools.set(schools);
            const first = this.selectableSchools()[0]?.id ?? '';
            this.form.controls.schoolId.setValue(first, { emitEvent: false });
            if (first) {
              this.loadRolesAndGroups(first);
            } else {
              this.isLoading.set(false);
              this.syncSelectControlStates();
            }
          },
          error: (error) => {
            this.submitError.set(
              this.userService.extractErrorMessage(
                error,
                this.i18n.locale() === 'fr' ? 'Impossible de charger les écoles.' : 'Failed to load the schools.'
              )
            );
            this.isLoading.set(false);
            this.syncSelectControlStates();
          }
        });
      return;
    }

    const allowed = this.selectableSchools();
    const schoolId =
      allowed.find((s) => s.id === this.session.activeSchoolId())?.id ??
      allowed[0]?.id ??
      this.session.activeSchoolId() ??
      '';
    this.form.controls.schoolId.setValue(schoolId, { emitEvent: false });
    if (schoolId) {
      this.loadRolesAndGroups(schoolId);
    } else {
      this.isLoading.set(false);
      this.syncSelectControlStates();
    }
  }

  isPlatformRoleSelected(): boolean {
    const selectedName = this.form.controls.role.value;
    const role = this.assignableRoles().find((r) => r.name === selectedName);
    return role?.scope === 'platform';
  }

  private syncSelectControlStates(): void {
    const roleControl = this.form.controls.role;
    if (this.isLoading()) {
      if (roleControl.enabled) roleControl.disable({ emitEvent: false });
    } else if (roleControl.disabled) {
      roleControl.enable({ emitEvent: false });
    }

    const groupControl = this.form.controls.groupId;
    const shouldDisableGroup = this.isGroupsLoading() || this.isPlatformRoleSelected();
    if (shouldDisableGroup) {
      if (groupControl.enabled) groupControl.disable({ emitEvent: false });
    } else if (groupControl.disabled) {
      groupControl.enable({ emitEvent: false });
    }
  }

  onSchoolChange(schoolId: string): void {
    this.form.controls.schoolId.setValue(schoolId, { emitEvent: false });
    // The group belongs to a school, so it is reset when the school moves.
    this.form.controls.groupId.setValue('', { emitEvent: false });
    this.groups.set([]);
    if (schoolId) {
      this.loadRolesAndGroups(schoolId);
    } else {
      this.isGroupsLoading.set(false);
      this.syncSelectControlStates();
    }
  }

  /** Roles and groups both depend on the school: load them together via switchMap so stale responses drop. */
  loadRolesAndGroups(schoolId: string): void {
    this.loadLookupsTrigger$.next(schoolId);
  }

  /** After the roles or groups of the school change, the parsed rows are checked again against them. */
  private revalidateBulkRows(): void {
    if (this.bulkRows().length === 0) return;
    const seenEmails = new Set<string>();
    this.bulkRows.set(
      this.bulkRows().map((row) =>
        row.status === 'created'
          ? row
          : {
              ...row,
              problem: this.validateBulkRow(row, seenEmails),
              status: 'pending',
              message: null
            }
      )
    );
  }

  fieldError(controlName: 'fullName' | 'email' | 'schoolId'): string {
    const control = this.form.controls[controlName];
    if (controlName === 'email' && this.emailError()) return this.emailError();
    if (!control.invalid || (!control.touched && !control.dirty)) return '';
    const isFr = this.i18n.locale() === 'fr';
    if (control.hasError('required')) {
      if (controlName === 'schoolId') return isFr ? 'Choisissez une école active.' : 'Choose an active school.';
      return controlName === 'email'
        ? isFr
          ? 'L’adresse e-mail est requise.'
          : 'The email address is required.'
        : isFr
          ? 'Le nom complet est requis.'
          : 'The full name is required.';
    }
    if (control.hasError('email')) {
      return isFr
        ? 'Saisissez une adresse e-mail valide, par exemple jeanne@ecole.fr.'
        : 'Enter a valid email address, for example jane@school.edu.';
    }
    if (control.hasError('maxlength')) {
      return controlName === 'email'
        ? isFr
          ? 'L’e-mail ne peut pas dépasser 254 caractères.'
          : 'The email cannot be longer than 254 characters.'
        : isFr
          ? 'Le nom ne peut pas dépasser 100 caractères.'
          : 'The name cannot be longer than 100 characters.';
    }
    return isFr ? 'Cette valeur n’est pas valide.' : 'This value is not valid.';
  }

  /** Trims (and lowercases) the email when the field loses focus or before submit. */
  normaliseEmail(): void {
    const control = this.form.controls.email;
    const trimmed = control.value.trim().toLowerCase();
    if (trimmed !== control.value) {
      control.setValue(trimmed, { emitEvent: false });
    }
  }

  submit(): void {
    if (this.isSaving() || !this.canInvite()) return;
    this.normaliseEmail();
    this.form.markAllAsTouched();
    this.emailError.set('');
    this.submitError.set('');
    const isFr = this.i18n.locale() === 'fr';

    if (this.form.invalid) {
      this.submitError.set(
        isFr
          ? 'Certains champs sont invalides. Vérifiez les messages ci-dessous.'
          : 'Some fields are invalid. Check the messages below.'
      );
      return;
    }

    const { fullName, email, schoolId, role, groupId } = this.form.getRawValue();
    const effectiveGroupId = this.isPlatformRoleSelected() ? '' : groupId;
    this.isSaving.set(true);

    this.userService
      .inviteUser({
        fullName: fullName.trim(),
        email: email.trim().toLowerCase(),
        schoolId: schoolId || undefined,
        role: role || undefined,
        ...(effectiveGroupId ? { groupId: effectiveGroupId } : {})
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (user: UserEntity) => {
          this.isSaving.set(false);
          const setupToken = user.setupToken?.trim();
          // The backend sends the invitation email automatically when mail delivery is configured.
          // The confirmation screen always carries the setup link (admin) so it can still be shared
          // manually if the provider is not configured or the email does not arrive.
          this.invitation.set({
            fullName: user.fullName,
            email: user.email,
            role: this.roleLabel(role),
            schoolName: this.schoolLabel(schoolId),
            groupName: this.groupLabel(effectiveGroupId),
            setupLink: setupToken ? this.buildSetupLink(setupToken) : null,
            expiresAt: user.setupTokenExpiresAt ?? null,
            emailSent: user.inviteEmailSent === true
          });
          this.toast.success(isFr ? 'Invitation créée' : 'Invitation created', {
            description: isFr
              ? `${user.fullName} est invité(e) comme ${this.roleLabel(role)} et apparaît dans la liste des utilisateurs avec le statut Invité.`
              : `${user.fullName} is invited as ${this.roleLabel(role)} and appears in the user list with the Invited status.`
          });
        },
        error: (error) => {
          this.isSaving.set(false);
          const message = this.userService.extractErrorMessage(
            error,
            isFr ? 'L’invitation n’a pas pu être envoyée.' : 'The invitation could not be sent.'
          );
          // A domain refusal belongs to the email field; anything else is a summary above the form.
          if (message.toLowerCase().includes('domain')) {
            this.emailError.set(message);
          } else {
            this.submitError.set(message);
          }
          this.toast.error(isFr ? 'Échec de l’invitation' : 'Invitation failed', { description: message });
        }
      });
  }

  roleLabel(role: string): string {
    return this.assignableRoles().find((option) => option.name === role)?.name ?? role;
  }

  schoolLabel(schoolId: string): string {
    return (
      this.selectableSchools().find((school) => school.id === schoolId)?.name ??
      this.schools().find((school) => school.id === schoolId)?.name ??
      (this.fixedSchoolName() || 'school')
    );
  }

  groupLabel(groupId: string): string | null {
    if (!groupId) return null;
    return this.groups().find((group) => group.id === groupId)?.name ?? null;
  }

  /** The setup page of an invited administrator, as the email will link to it (#58, #26). */
  buildSetupLink(token: string): string {
    const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
    return `${origin}/admin/set-first-password/${token}`;
  }

  /** Copies the setup link, so it can be shared by hand until the mail transport exists. */
  copySetupLink(): void {
    const link = this.invitation()?.setupLink;
    if (!link) return;
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      clipboard.writeText(link).then(
        () => this.copied.set(true),
        () => this.copied.set(false)
      );
    }
  }

  /** Starts a fresh invitation without leaving the page. */
  inviteAnother(): void {
    this.invitation.set(null);
    this.copied.set(false);
    this.emailError.set('');
    this.submitError.set('');
    this.form.reset(
      {
        fullName: '',
        email: '',
        schoolId: this.form.controls.schoolId.value,
        role: this.assignableRoles()[0]?.name ?? 'STUDENT',
        groupId: ''
      },
      { emitEvent: false }
    );
    this.form.markAsPristine();
    this.form.markAsUntouched();
    this.syncSelectControlStates();
  }

  cancel(): void {
    void this.router.navigate(['/admin/users']);
  }

  goToUsers(): void {
    void this.router.navigate(['/admin/users']);
  }

  // --- Bulk invitation (#58) ---------------------------------------------

  setMode(mode: 'single' | 'bulk'): void {
    this.mode.set(mode);
    this.bulkParseError.set('');
  }

  setBulkFormat(format: 'csv' | 'json'): void {
    this.bulkFormat.set(format);
    this.bulkRows.set([]);
    this.bulkParseError.set('');
  }

  onBulkTextChange(text: string): void {
    this.bulkText.set(text);
    this.bulkRows.set([]);
    this.bulkParseError.set('');
  }

  csvColumnDescription(name: string, fallback: string): string {
    if (this.i18n.locale() !== 'fr') return fallback;
    switch (name) {
      case 'email':
        return 'Adresse à inviter ; son domaine doit être autorisé par l’école.';
      case 'fullName':
        return 'Nom affiché dans la liste des utilisateurs (alias : name).';
      case 'role':
        return 'Un rôle de l’école, STUDENT par défaut.';
      case 'groupId':
        return 'Identifiant d’un groupe de l’école ; laisser vide sans groupe.';
      default:
        return fallback;
    }
  }

  /** Reads the file that was picked and puts its text in the box, as if it had been pasted. */
  async onBulkFileChange(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      this.onBulkTextChange(text);
      this.parseBulk();
    } catch {
      this.bulkParseError.set(
        this.i18n.locale() === 'fr'
          ? 'Impossible de lire le fichier. Collez son contenu à la place.'
          : 'The file could not be read. Paste its content instead.'
      );
    } finally {
      // Let the same file be picked again after an edit.
      input.value = '';
    }
  }

  /** Parses the box according to the format, validates every row, and fills the preview. */
  parseBulk(): void {
    this.bulkParseError.set('');
    const text = this.bulkText().trim();
    const isFr = this.i18n.locale() === 'fr';
    if (!text) {
      this.bulkRows.set([]);
      this.bulkParseError.set(
        isFr ? 'Collez les lignes ou choisissez un fichier d’abord.' : 'Paste the rows or pick a file first.'
      );
      return;
    }

    let rows: BulkInviteRow[];
    try {
      rows = this.bulkFormat() === 'csv' ? this.parseCsv(text) : this.parseJson(text);
    } catch (error) {
      this.bulkRows.set([]);
      this.bulkParseError.set(
        error instanceof Error
          ? error.message
          : isFr
            ? 'Le contenu n’a pas pu être lu.'
            : 'The content could not be read.'
      );
      return;
    }

    if (rows.length === 0) {
      this.bulkRows.set([]);
      this.bulkParseError.set(
        isFr ? 'Aucune ligne n’a été trouvée dans ce contenu.' : 'No row was found in that content.'
      );
      return;
    }

    const seenEmails = new Set<string>();
    this.bulkRows.set(rows.map((row) => ({ ...row, problem: this.validateBulkRow(row, seenEmails) })));
    this.bulkProgress.set(0);
  }

  /** Sends the rows one by one, so one refusal does not stop the others; the table keeps the outcome. */
  async runBulk(): Promise<void> {
    const rows = this.bulkRows();
    if (rows.length === 0 || this.isBulkRunning() || this.bulkReadyCount() === 0 || !this.canInvite()) return;
    const isFr = this.i18n.locale() === 'fr';

    const schoolId = this.form.controls.schoolId.value;
    if (!schoolId) {
      this.bulkParseError.set(
        isFr
          ? 'Choisissez d’abord l’école : toutes les invitations du lot y seront envoyées.'
          : 'Choose the school first: every invitation of the batch goes into it.'
      );
      return;
    }

    this.isBulkRunning.set(true);
    this.bulkProgress.set(0);
    let created = 0;

    for (let index = 0; index < rows.length; index++) {
      if (this.destroyed) break;
      const row = rows[index];
      if (row.status === 'created') {
        continue;
      }
      if (row.problem !== null) {
        rows[index] = { ...row, status: 'skipped', message: row.problem };
        this.bulkRows.set([...rows]);
        continue;
      }

      try {
        const user = await firstValueFrom(
          this.userService.inviteUser({
            email: row.email,
            fullName: row.fullName,
            schoolId,
            role: row.role || undefined,
            ...(row.groupId ? { groupId: row.groupId } : {})
          })
        );
        if (this.destroyed) break;
        created += 1;
        rows[index] = {
          ...row,
          status: 'created',
          message: isFr ? `Invité(e) : ${user.email}` : `Invited ${user.email}`
        };
      } catch (error) {
        if (this.destroyed) break;
        rows[index] = {
          ...row,
          status: 'failed',
          message: this.userService.extractErrorMessage(
            error,
            isFr ? 'L’invitation a été refusée.' : 'The invitation was refused.'
          )
        };
      }
      this.bulkRows.set([...rows]);
      this.bulkProgress.set(index + 1);
    }

    if (this.destroyed) return;
    this.isBulkRunning.set(false);
    const failed = rows.filter((row) => row.status === 'failed').length;
    this.toast.success(isFr ? 'Invitation en masse terminée' : 'Bulk invitation finished', {
      description: isFr
        ? `${created} invité(s), ${failed} refusé(s). Chaque ligne conserve son message ci-dessous.`
        : `${created} invited, ${failed} refused. Each row keeps its own message below.`
    });
  }

  /** Clears the bulk box and its results, to start another batch. */
  resetBulk(): void {
    this.bulkText.set('');
    this.bulkRows.set([]);
    this.bulkParseError.set('');
    this.bulkProgress.set(0);
  }

  /**
   * A small CSV reader: comma-separated, quoted fields allowed (with `""` for a quote inside), a header row
   * naming the columns. `email` and `fullName` are required; `role` and `groupId` are optional.
   */
  private parseCsv(text: string): BulkInviteRow[] {
    const table = this.readCsvTable(text);
    if (table.length === 0) return [];

    const header = table[0].map((cell) => cell.trim().toLowerCase());
    const column = (names: string[]): number => header.findIndex((cell) => names.includes(cell));
    const emailAt = column(['email', 'e-mail']);
    const nameAt = column(['fullname', 'full name', 'name']);
    const roleAt = column(['role']);
    const groupAt = column(['groupid', 'group id', 'group']);

    if (emailAt < 0 || nameAt < 0) {
      throw new Error(
        this.i18n.locale() === 'fr'
          ? 'La ligne d’en-tête doit contenir au moins les colonnes « email » et « fullName ».'
          : 'The header row must contain at least "email" and "fullName" columns.'
      );
    }

    return table.slice(1).map((cells, index) => ({
      line: index + 2,
      email: (cells[emailAt] ?? '').trim().toLowerCase(),
      fullName: (cells[nameAt] ?? '').trim(),
      role: (roleAt >= 0 ? (cells[roleAt] ?? '').trim().toUpperCase() : ''),
      groupId: (groupAt >= 0 ? (cells[groupAt] ?? '').trim() : ''),
      problem: null,
      status: 'pending' as const,
      message: null
    }));
  }

  /** Splits CSV text into rows of cells, honouring quoted fields and CRLF. */
  private readCsvTable(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;

    for (let index = 0; index < text.length; index++) {
      const char = text[index];

      if (quoted) {
        if (char === '"' && text[index + 1] === '"') {
          cell += '"';
          index++;
        } else if (char === '"') {
          quoted = false;
        } else {
          cell += char;
        }
        continue;
      }

      if (char === '"') {
        quoted = true;
      } else if (char === ',') {
        row.push(cell);
        cell = '';
      } else if (char === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else if (char !== '\r') {
        cell += char;
      }
    }

    if (cell !== '' || row.length > 0) {
      row.push(cell);
      rows.push(row);
    }

    // A trailing empty line is not a row.
    return rows.filter((cells) => cells.some((value) => value.trim() !== ''));
  }

  /** Accepts an array of objects, or `{ "users": [...] }`, with the same fields as the CSV. */
  private parseJson(text: string): BulkInviteRow[] {
    let parsed: unknown;
    const isFr = this.i18n.locale() === 'fr';
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        isFr
          ? 'Ce JSON n’est pas valide. Le champ accepte un tableau d’objets ou { "users": [...] }.'
          : 'That is not valid JSON. The box accepts an array of objects, or { "users": [...] }.'
      );
    }

    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { users?: unknown }).users)
        ? ((parsed as { users: unknown[] }).users)
        : null;

    if (!list) {
      throw new Error(
        isFr
          ? 'Le JSON doit être un tableau d’objets ou un objet contenant un tableau « users ».'
          : 'The JSON must be an array of objects, or an object with a "users" array.'
      );
    }

    return list.map((entry, index) => {
      const item = (entry ?? {}) as Record<string, unknown>;
      return {
        line: index + 1,
        email: String(item['email'] ?? '').trim().toLowerCase(),
        fullName: String(item['fullName'] ?? item['name'] ?? '').trim(),
        role: String(item['role'] ?? '').trim().toUpperCase(),
        groupId: String(item['groupId'] ?? '').trim(),
        problem: null,
        status: 'pending' as const,
        message: null
      };
    });
  }

  /** Everything that can be checked before the round trip: email shape/length, duplicates, name, role and group of the school. */
  private validateBulkRow(row: BulkInviteRow, seenEmails: Set<string>): string | null {
    const isFr = this.i18n.locale() === 'fr';
    if (!row.email) return isFr ? 'L’e-mail est manquant.' : 'The email is missing.';
    if (row.email.length > 254) {
      return isFr ? 'L’e-mail ne peut pas dépasser 254 caractères.' : 'The email cannot be longer than 254 characters.';
    }
    if (!EMAIL_PATTERN.test(row.email)) {
      return isFr ? `« ${row.email} » n’est pas une adresse e-mail valide.` : `"${row.email}" is not a valid email address.`;
    }
    if (seenEmails.has(row.email)) {
      return isFr ? `« ${row.email} » apparaît deux fois dans ce lot.` : `"${row.email}" appears twice in this batch.`;
    }
    seenEmails.add(row.email);

    if (!row.fullName) return isFr ? 'Le nom complet est manquant.' : 'The full name is missing.';
    if (row.fullName.length > 100) {
      return isFr
        ? 'Le nom complet ne peut pas dépasser 100 caractères.'
        : 'The full name cannot be longer than 100 characters.';
    }

    let matchedRole: AssignableRoleOption | undefined;
    if (row.role) {
      matchedRole = this.assignableRoles().find((option) => option.name.toUpperCase() === row.role);
      if (!matchedRole) {
        return isFr ? `« ${row.role} » n’est pas un rôle que vous pouvez attribuer.` : `"${row.role}" is not a role you can assign.`;
      }
    }

    if (row.groupId) {
      if (matchedRole?.scope === 'platform') {
        return isFr
          ? 'Un rôle plateforme ne peut pas être limité à un groupe d’école.'
          : 'A platform role cannot be limited to a school group.';
      }
      const group = this.groups().find((option) => option.id === row.groupId);
      if (!group) {
        return isFr
          ? `Aucun groupe de cette école ne porte l’identifiant « ${row.groupId} ».`
          : `No group of this school has the id "${row.groupId}".`;
      }
    }

    return null;
  }
}
