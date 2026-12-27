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

// project import
import { ProfileService } from 'src/app/admin/identity/profile/services/profile.service';
import { validateAvatarFile } from 'src/app/admin/identity/profile/utils/avatar-file.util';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';
import { SharedModule } from 'src/app/admin/theme/shared/shared.module';

// icon
import { IconService } from '@ant-design/icons-angular';
import { ArrowRightOutline, UserOutline } from '@ant-design/icons-angular/icons';

@Component({
  selector: 'app-nav-right',
  imports: [SharedModule, ReactiveFormsModule, RouterModule],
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
      this.nameError.set('Name must be at least 2 characters long.');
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
        this.isSavingName.set(false);
        this.session.syncProfileIdentity({
          fullName: updated.fullName,
          avatarUrl: updated.avatarUrl,
          updatedAt: updated.updatedAt,
        });
        this.nameForm.patchValue({ fullName: updated.fullName });
        this.nameForm.markAsPristine();
        this.nameSuccess.set('Display name updated.');
        this.toast?.success('Profile Updated', {
          description: 'Your display name has been updated.',
        });
      },
      error: (error) => {
        this.isSavingName.set(false);
        const msg = this.profileService.extractErrorMessage(
          error,
          'Could not update your display name.',
        );
        this.nameError.set(msg);
        this.toast?.error('Update Failed', { description: msg });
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
      const msg = validation.error ?? 'Invalid profile picture.';
      this.avatarError.set(msg);
      this.toast?.error('Invalid Image', { description: msg });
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
        this.isUploadingAvatar.set(false);
        this.clearLocalPreview();
        this.session.syncProfileIdentity({
          avatarUrl: res.avatarUrl,
          updatedAt: res.updatedAt,
        });
        this.toast?.success('Profile Picture Saved', {
          description: 'Your profile picture has been saved.',
        });
      },
      error: (error) => {
        this.isUploadingAvatar.set(false);
        this.clearLocalPreview();
        const msg = this.profileService.extractErrorMessage(
          error,
          'Could not upload profile picture.',
        );
        this.avatarError.set(msg);
        this.toast?.error('Upload Failed', { description: msg });
      },
    });
  }

  removeAvatar(): void {
    if (!this.session.user()?.avatarUrl || this.isUploadingAvatar()) return;

    this.avatarError.set('');
    this.isUploadingAvatar.set(true);
    this.profileService.removeAvatar().subscribe({
      next: (res) => {
        this.isUploadingAvatar.set(false);
        this.clearLocalPreview();
        this.session.syncProfileIdentity({
          avatarUrl: null,
          updatedAt: res.updatedAt,
        });
        this.toast?.success('Profile Picture Removed', {
          description: 'Your profile picture has been removed.',
        });
      },
      error: (error) => {
        this.isUploadingAvatar.set(false);
        const msg = this.profileService.extractErrorMessage(
          error,
          'Could not remove profile picture.',
        );
        this.avatarError.set(msg);
        this.toast?.error('Removal Failed', { description: msg });
      },
    });
  }

  openViewProfile(): void {
    this.profileDropdown()?.close();
    void this.router.navigateByUrl('/admin/profile');
  }

  private clearLocalPreview(): void {
    const url = this.localPreviewUrl();
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
    this.localPreviewUrl.set(null);
  }
}
