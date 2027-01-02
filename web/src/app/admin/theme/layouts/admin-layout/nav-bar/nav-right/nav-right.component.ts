// angular import
import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { NgbDropdown } from '@ng-bootstrap/ng-bootstrap';
import { GoeyToastService } from 'goey-toast-angular';
import { finalize } from 'rxjs';

// project import
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { LanguageSwitcherComponent } from 'src/app/admin/core/i18n/language-switcher.component';
import { ProfileService } from 'src/app/admin/identity/profile/services/profile.service';
import { validateAvatarFile } from 'src/app/admin/identity/profile/utils/avatar-file.util';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';
import { SharedModule } from 'src/app/admin/theme/shared/shared.module';

// icon
import { IconService } from '@ant-design/icons-angular';
import { ArrowRightOutline, UserOutline } from '@ant-design/icons-angular/icons';

@Component({
  selector: 'app-nav-right',
  imports: [SharedModule, ReactiveFormsModule, RouterModule, LanguageSwitcherComponent],
  templateUrl: './nav-right.component.html',
  styleUrls: ['./nav-right.component.scss'],
})
export class NavRightComponent {
  private readonly iconService = inject(IconService);
  private readonly fb = inject(FormBuilder);
  private readonly router = inject(Router);
  private readonly profileService = inject(ProfileService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);
  readonly profileDropdown = viewChild<NgbDropdown>('profileDropdown');

  // public props
  styleSelectorToggle = input<boolean>();
  readonly Customize = output();
  windowWidth: number;
  screenFull: boolean = true;
  direction: string = 'ltr';

  readonly isSavingName = signal<boolean>(false);
  readonly nameSuccess = signal<string>('');
  readonly nameError = signal<string>('');
  readonly isUploadingAvatar = signal<boolean>(false);
  readonly isLoggingOut = signal<boolean>(false);
  readonly avatarError = signal<string>('');
  readonly localPreviewUrl = signal<string | null>(null);

  readonly nameForm = this.fb.nonNullable.group({
    fullName: ['', [Validators.required, Validators.minLength(2), Validators.maxLength(191)]],
  });

  readonly displayDropdownAvatarUrl = computed<string | null>(
    () => this.localPreviewUrl() ?? this.session.avatarObjectUrl(),
  );

  constructor() {
    this.windowWidth = window.innerWidth;
    this.iconService.addIcon(ArrowRightOutline, UserOutline);

    effect(() => {
      const currentName = this.session.user()?.fullName ?? '';
      untracked(() => {
        if (this.nameForm.pristine) {
          this.nameForm.patchValue({ fullName: currentName }, { emitEvent: false });
        }
      });
    });

    this.destroyRef.onDestroy(() => this.clearLocalPreview());
  }

  onSchoolChange(schoolId: string): void {
    this.session.selectSchool(schoolId || null);
  }

  saveName(): void {
    if (this.nameForm.invalid || this.isSavingName()) return;
    const trimmed = this.nameForm.controls.fullName.value.trim();
    if (trimmed.length < 2) {
      this.nameError.set(this.i18n.dict().header.nameMinError);
      return;
    }

    const currentName = this.session.user()?.fullName ?? '';
    if (trimmed === currentName) {
      this.nameForm.markAsPristine();
      return;
    }

    this.isSavingName.set(true);
    this.nameError.set('');
    this.nameSuccess.set('');

    this.profileService.updateProfile({ fullName: trimmed }).subscribe({
      next: (updated) => {
        const t = this.i18n.dict().header;
        this.isSavingName.set(false);
        this.session.syncProfileIdentity({
          fullName: updated.fullName,
          avatarUrl: updated.avatarUrl,
          updatedAt: updated.updatedAt,
        });
        this.nameForm.patchValue({ fullName: updated.fullName });
        this.nameForm.markAsPristine();
        this.nameSuccess.set(t.displayNameUpdated);
        this.toast?.success(t.profileUpdatedTitle, {
          description: t.profileUpdatedBody,
        });
      },
      error: (error) => {
        const t = this.i18n.dict().header;
        this.isSavingName.set(false);
        const msg = this.profileService.extractErrorMessage(
          error,
          t.nameUpdateFailedBody,
        );
        this.nameError.set(msg);
        this.toast?.error(t.nameUpdateFailedTitle, { description: msg });
      },
    });
  }

  onAvatarSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (input) {
      input.value = '';
    }
    if (!file || this.isUploadingAvatar()) return;

    this.avatarError.set('');
    const validation = validateAvatarFile(file);
    if (!validation.valid) {
      const t = this.i18n.dict().header;
      const msg = validation.error ? this.i18n.t(validation.error) : t.invalidImageBody;
      this.avatarError.set(msg);
      this.toast?.error(t.invalidImageTitle, { description: msg });
      return;
    }

    if (
      !validation.isHeic &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      this.clearLocalPreview();
      this.localPreviewUrl.set(URL.createObjectURL(file));
    }

    this.isUploadingAvatar.set(true);
    this.profileService.uploadAvatar(file).subscribe({
      next: (res) => {
        const t = this.i18n.dict().header;
        this.isUploadingAvatar.set(false);
        this.clearLocalPreview();
        this.session.syncProfileIdentity({
          avatarUrl: res.avatarUrl,
          updatedAt: res.updatedAt,
        });
        this.toast?.success(t.avatarSavedTitle, {
          description: t.avatarSavedBody,
        });
      },
      error: (error) => {
        const t = this.i18n.dict().header;
        this.isUploadingAvatar.set(false);
        this.clearLocalPreview();
        const msg = this.profileService.extractErrorMessage(
          error,
          t.uploadFailedBody,
        );
        this.avatarError.set(msg);
        this.toast?.error(t.uploadFailedTitle, { description: msg });
      },
    });
  }

  removeAvatar(): void {
    if (!this.session.user()?.avatarUrl || this.isUploadingAvatar()) return;

    this.avatarError.set('');
    this.isUploadingAvatar.set(true);
    this.profileService.removeAvatar().subscribe({
      next: (res) => {
        const t = this.i18n.dict().header;
        this.isUploadingAvatar.set(false);
        this.clearLocalPreview();
        this.session.syncProfileIdentity({
          avatarUrl: null,
          updatedAt: res.updatedAt,
        });
        this.toast?.success(t.avatarRemovedTitle, {
          description: t.avatarRemovedBody,
        });
      },
      error: (error) => {
        const t = this.i18n.dict().header;
        this.isUploadingAvatar.set(false);
        const msg = this.profileService.extractErrorMessage(
          error,
          t.removalFailedBody,
        );
        this.avatarError.set(msg);
        this.toast?.error(t.removalFailedTitle, { description: msg });
      },
    });
  }

  openViewProfile(): void {
    this.profileDropdown()?.close();
    void this.router.navigateByUrl('/admin/profile');
  }

  /** Signs out: revokes the server session, clears local state, then goes to the login page. */
  logOut(): void {
    if (this.isLoggingOut()) return;
    this.isLoggingOut.set(true);
    this.profileDropdown()?.close();
    this.clearLocalPreview();
    this.session
      .logOut()
      .pipe(finalize(() => this.isLoggingOut.set(false)))
      .subscribe({
        next: () => {
          void this.router.navigateByUrl('/admin/login');
        },
      });
  }

  private clearLocalPreview(): void {
    const url = this.localPreviewUrl();
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
    this.localPreviewUrl.set(null);
  }
}
