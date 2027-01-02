import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, throwError } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import { AvatarUpdateResult, UpdateMyProfilePayload, UserProfile } from '../models/profile.model';

@Injectable({
  providedIn: 'root',
})
export class ProfileService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly apiUrl = environment.apiUrl;

  /** Fetches the signed-in user's full profile and user-type-specific summary (`GET /profile`). */
  getProfile(): Observable<UserProfile> {
    return this.http
      .get<UserProfile>(`${this.apiUrl}/profile`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** Updates the signed-in user's display name (`PATCH /profile`). */
  updateProfile(payload: UpdateMyProfilePayload): Observable<UserProfile> {
    return this.http
      .patch<UserProfile>(`${this.apiUrl}/profile`, { fullName: payload.fullName.trim() })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** Uploads or replaces the signed-in user's profile picture in folder storage (`POST /profile/avatar`). */
  uploadAvatar(file: File): Observable<AvatarUpdateResult> {
    const formData = new FormData();
    formData.append('file', file, file.name);
    return this.http
      .post<AvatarUpdateResult>(`${this.apiUrl}/profile/avatar`, formData)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** Deletes the signed-in user's profile picture (`DELETE /profile/avatar`). */
  removeAvatar(): Observable<AvatarUpdateResult> {
    return this.http
      .delete<AvatarUpdateResult>(`${this.apiUrl}/profile/avatar`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** Revokes another active session/device belonging to the signed-in user (`DELETE /auth/sessions/:id`). */
  revokeOtherSession(sessionId: string): Observable<void> {
    return this.http
      .delete<void>(`${this.apiUrl}/auth/sessions/${encodeURIComponent(sessionId)}`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  extractErrorMessage(error: unknown, fallback = this.i18n.t('errors.unexpected')): string {
    if (error instanceof HttpErrorResponse) {
      if (error.error && typeof error.error === 'object') {
        const body = error.error as { message?: string | string[]; error?: string };
        if (Array.isArray(body.message) && body.message.length > 0) {
          return body.message.join('. ');
        }
        if (typeof body.message === 'string' && body.message.trim()) {
          return body.message;
        }
        if (typeof body.error === 'string' && body.error.trim()) {
          return body.error;
        }
      }
      if (error.status === 0) {
        return this.i18n.t('errors.unreachable');
      }
      if (error.status === 413) {
        return this.i18n.t('errors.avatarTooLarge');
      }
    }
    return fallback;
  }
}
