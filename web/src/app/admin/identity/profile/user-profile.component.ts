import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { CardComponent } from '../../theme/shared/components/card/card.component';
import { PortalSessionService } from '../services/portal-session.service';
import { ConfirmationModalComponent } from '../users/components/confirmation-modal/confirmation-modal.component';
import { ActiveSession } from '../users/models/user.model';
import { UserProfile } from './models/profile.model';
import { ProfileService } from './services/profile.service';
import { computeUserInitials, validateAvatarFile } from './utils/avatar-file.util';

@Component({
  selector: 'app-user-profile',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    RouterModule,
    CardComponent,
    ConfirmationModalComponent,
  ],
  templateUrl: './user-profile.component.html',
  styleUrls: ['./user-profile.component.scss'],
})
export class UserProfileComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly profileService = inject(ProfileService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);

  readonly profile = signal<UserProfile | null>(null);
  readonly isLoading = signal<boolean>(true);
  readonly loadError = signal<string>('');

  readonly isSavingName = signal<boolean>(false);
  readonly nameSuccess = signal<string>('');
  readonly nameError = signal<string>('');

  readonly isUploadingAvatar = signal<boolean>(false);
  readonly avatarError = signal<string>('');
  readonly localPreviewUrl = signal<string | null>(null);

  readonly copiedId = signal<boolean>(false);

  readonly modalType = signal<'remove-avatar' | 'revoke-session' | null>(null);
  readonly modalLoading = signal<boolean>(false);
  readonly selectedSessionToRevoke = signal<ActiveSession | null>(null);

  readonly nameForm = this.fb.nonNullable.group({
    fullName: ['', [Validators.required, Validators.minLength(2), Validators.maxLength(191)]],
  });

  readonly displayAvatarUrl = computed<string | null>(() => {
    const preview = this.localPreviewUrl();
    if (preview) return preview;
    if (!this.profile()?.avatarUrl) return null;
    return this.session.avatarObjectUrl();
  });

  readonly displayInitials = computed<string>(() => {
    const p = this.profile();
    return computeUserInitials(
      p?.fullName || this.session.user()?.fullName,
      p?.email || this.session.user()?.email,
    );
  });

  readonly roleBadgeClass = computed<string>(() => {
    switch (this.profile()?.portalUserType) {
      case 'platform_admin':
        return 'bg-light-primary text-primary border border-primary';
      case 'school_admin':
        return 'bg-light-info text-info border border-info';
      case 'document_staff':
        return 'bg-light-success text-success border border-success';
      default:
        return 'bg-light-secondary text-secondary border border-secondary';
    }
  });

  readonly roleIconClass = computed<string>(() => {
    switch (this.profile()?.portalUserType) {
      case 'platform_admin':
        return 'ti-shield-check';
      case 'school_admin':
        return 'ti-building';
      case 'document_staff':
        return 'ti-books';
      default:
        return 'ti-user';
    }
  });

  readonly hasOtherSessions = computed<boolean>(() =>
    (this.profile()?.sessions ?? []).some((s) => !s.current),
  );

  readonly isPlatformAdmin = computed<boolean>(
    () => this.profile()?.portalUserType === 'platform_admin',
  );

  readonly isSchoolAdmin = computed<boolean>(
    () => this.profile()?.portalUserType === 'school_admin',
  );

  readonly isDocumentStaff = computed<boolean>(
    () => this.profile()?.portalUserType === 'document_staff',
  );

  constructor() {
    this.destroyRef.onDestroy(() => this.clearLocalPreview());
  }

  ngOnInit(): void {
    this.loadProfile();
  }

  loadProfile(): void {
    this.isLoading.set(true);
    this.loadError.set('');

    this.profileService.getProfile().subscribe({
      next: (data) => {
        this.applyProfile(data);
        this.isLoading.set(false);
      },
      error: (error) => {
        this.isLoading.set(false);
        this.loadError.set(
          this.profileService.extractErrorMessage(error, 'Failed to load your profile.'),
        );
      },
    });
  }

  saveFullName(): void {
    const current = this.profile();
    if (!current || this.nameForm.invalid || this.isSavingName()) return;

    const trimmedName = this.nameForm.controls.fullName.value.trim();
    if (trimmedName.length < 2) {
      this.nameError.set('Full name must be at least 2 characters long.');
      return;
    }
    if (trimmedName === current.fullName) {
      this.nameForm.markAsPristine();
      return;
    }

    this.isSavingName.set(true);
    this.nameSuccess.set('');
    this.nameError.set('');

    this.profileService.updateProfile({ fullName: trimmedName }).subscribe({
      next: (updated) => {
        this.applyProfile(updated);
        this.isSavingName.set(false);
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

  resetNameForm(): void {
    const current = this.profile();
    if (!current) return;
    this.nameForm.patchValue({ fullName: current.fullName });
    this.nameForm.markAsPristine();
    this.nameError.set('');
    this.nameSuccess.set('');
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
      const msg = validation.error ?? 'Invalid image file.';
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
        this.profile.update((prev) =>
          prev ? { ...prev, avatarUrl: res.avatarUrl, updatedAt: res.updatedAt } : prev,
        );
        this.session.syncProfileIdentity({
          avatarUrl: res.avatarUrl,
          updatedAt: res.updatedAt,
        });
        this.toast?.success('Profile Picture Saved', {
          description: 'Your new profile picture has been stored.',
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

  openRemoveAvatarModal(): void {
    if (!this.profile()?.avatarUrl || this.isUploadingAvatar()) return;
    this.modalType.set('remove-avatar');
  }

  openRevokeSessionModal(sessionItem: ActiveSession): void {
    if (sessionItem.current) return;
    this.selectedSessionToRevoke.set(sessionItem);
    this.modalType.set('revoke-session');
  }

  closeModal(): void {
    if (this.modalLoading()) return;
    this.modalType.set(null);
    this.selectedSessionToRevoke.set(null);
  }

  handleModalConfirm(): void {
    const type = this.modalType();
    if (!type || this.modalLoading()) return;

    this.modalLoading.set(true);
    if (type === 'remove-avatar') {
      this.executeRemoveAvatar();
      return;
    }
    if (type === 'revoke-session') {
      this.executeRevokeOtherSession();
    }
  }

  copyUserId(): void {
    const id = this.profile()?.id;
    if (!id || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(id);
    this.copiedId.set(true);
    this.toast?.info('Copied', { description: 'User ID copied to clipboard.' });
    setTimeout(() => this.copiedId.set(false), 2000);
  }

  getDeviceIcon(platform?: string | null, userAgent?: string | null): string {
    const text = `${platform || ''} ${userAgent || ''}`.toLowerCase();
    if (
      text.includes('android') ||
      text.includes('iphone') ||
      text.includes('ios') ||
      text.includes('mobile')
    ) {
      return 'ti-device-mobile';
    }
    if (text.includes('tablet') || text.includes('ipad')) {
      return 'ti-device-tablet';
    }
    return 'ti-device-laptop';
  }

  private applyProfile(data: UserProfile): void {
    this.profile.set(data);
    this.nameForm.patchValue({ fullName: data.fullName });
    this.nameForm.markAsPristine();
    this.session.syncProfileIdentity({
      fullName: data.fullName,
      avatarUrl: data.avatarUrl,
      updatedAt: data.updatedAt,
    });
  }

  private executeRemoveAvatar(): void {
    this.profileService.removeAvatar().subscribe({
      next: (res) => {
        this.modalLoading.set(false);
        this.closeModal();
        this.clearLocalPreview();
        this.avatarError.set('');
        this.profile.update((prev) =>
          prev ? { ...prev, avatarUrl: null, updatedAt: res.updatedAt } : prev,
        );
        this.session.syncProfileIdentity({
          avatarUrl: null,
          updatedAt: res.updatedAt,
        });
        this.toast?.success('Profile Picture Removed', {
          description: 'Your profile picture has been deleted.',
        });
      },
      error: (error) => {
        this.modalLoading.set(false);
        this.closeModal();
        const msg = this.profileService.extractErrorMessage(
          error,
          'Could not remove profile picture.',
        );
        this.avatarError.set(msg);
        this.toast?.error('Removal Failed', { description: msg });
      },
    });
  }

  private executeRevokeOtherSession(): void {
    const target = this.selectedSessionToRevoke();
    if (!target || target.current) {
      this.modalLoading.set(false);
      this.closeModal();
      return;
    }

    this.profileService.revokeOtherSession(target.id).subscribe({
      next: () => {
        this.modalLoading.set(false);
        this.closeModal();
        this.profile.update((prev) =>
          prev ? { ...prev, sessions: prev.sessions.filter((s) => s.id !== target.id) } : prev,
        );
        this.toast?.success('Session Revoked', {
          description: 'The selected device has been disconnected.',
        });
      },
      error: (error) => {
        this.modalLoading.set(false);
        this.closeModal();
        const msg = this.profileService.extractErrorMessage(error, 'Failed to revoke session.');
        this.toast?.error('Revocation Failed', { description: msg });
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
