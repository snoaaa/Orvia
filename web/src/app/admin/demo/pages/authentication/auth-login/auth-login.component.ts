import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { Router, RouterModule } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { LanguageSwitcherComponent } from 'src/app/admin/core/i18n/language-switcher.component';
import {
  PortalSessionService,
  PortalSessionUser
} from 'src/app/admin/identity/services/portal-session.service';
import { environment } from 'src/environments/environment';

/** Response of POST /auth/admin/login (TokenPairEntity in the API). */
export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  sessionId: string;
  refreshExpiresAt: string;
}

/** Subset of GET /auth/me used on the portal login page. */
export type AuthenticatedPortalUser = PortalSessionUser;

/**
 * Web portal login (spec §4.6 NB): administrators sign in with email + password.
 * The Google sign-in option was removed from the portal frontend; the API endpoints are unchanged.
 */
@Component({
  selector: 'app-auth-login',
  imports: [RouterModule, LanguageSwitcherComponent],
  templateUrl: './auth-login.component.html',
  styleUrl: './auth-login.component.scss'
})
export class AuthLoginComponent {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly toast = inject(GoeyToastService);
  private readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly loading = signal(false);
  readonly error = signal('');
  readonly showPassword = signal(false);

  togglePasswordVisibility(): void {
    this.showPassword.update((v) => !v);
  }

  /**
   * Signs in through email + password, populates the session store with roles, permissions,
   * and schools, and redirects to the role-appropriate default landing page (#92).
   */
  signIn(email: string, password: string): void {
    if (this.loading()) return;

    this.loading.set(true);
    this.error.set('');

    this.http.post<TokenPair>(`${environment.apiUrl}/auth/admin/login`, { email, password }).subscribe({
      next: ({ accessToken, refreshToken }) => {
        localStorage.setItem('accessToken', accessToken);
        localStorage.setItem('refreshToken', refreshToken);

        this.http
          .get<PortalSessionUser>(`${environment.apiUrl}/auth/me`, {
            headers: { Authorization: `Bearer ${accessToken}` }
          })
          .subscribe({
            next: (me) => {
              const t = this.i18n.dict().auth;
              this.session.setUser(me);
              this.loading.set(false);
              this.toast.success(t.signedInTitle, { description: t.welcomeConsole });
              void this.router.navigateByUrl(this.session.defaultLandingUrl());
            },
            error: () => {
              const t = this.i18n.dict().auth;
              this.loading.set(false);
              this.toast.success(t.signedInTitle, { description: t.welcomeConsole });
              void this.router.navigateByUrl('/admin/dashboard/default');
            }
          });
      },
      error: (response: HttpErrorResponse) => {
        const t = this.i18n.dict().auth;
        this.loading.set(false);
        const errorMsg = readErrorMessage(response, t.loginFailedDefault);
        this.error.set(errorMsg);
        this.toast.error(t.authFailedTitle, { description: errorMsg });
      }
    });
  }
}

/** Nest returns `message` as a string or, for DTO validation, as an array of strings. */
function readErrorMessage(response: HttpErrorResponse, fallback: string): string {
  const body: unknown = response.error;
  if (body && typeof body === 'object' && 'message' in body) {
    const message = (body as { message?: unknown }).message;
    if (Array.isArray(message)) return message.join('. ');
    if (typeof message === 'string') return message;
  }
  return fallback;
}
