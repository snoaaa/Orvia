import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { map } from 'rxjs';
import { PortalSessionService } from '../services/portal-session.service';

/**
 * Route guard factory that blocks direct URL access to pages whose required permission
 * is not held by the signed-in user, redirecting to the 'Not Allowed' page (`/admin/forbidden`) (#92).
 */
export function portalPermissionGuard(required: string | readonly string[]): CanActivateFn {
  const requiredList = Array.isArray(required) ? required : [required];

  return (_route, state) => {
    const session = inject(PortalSessionService);
    const router = inject(Router);
    const toast = inject(GoeyToastService, { optional: true });
    const i18n = inject(I18nService);

    return session.ensureLoaded().pipe(
      map(() => {
        if (session.hasAnyPermission(requiredList)) {
          return true;
        }

        toast?.error(i18n.t('errors.pageForbiddenTitle'), {
          description: i18n.t('errors.pageForbidden')
        });
        void router.navigate(['/admin/forbidden'], {
          queryParams: { blocked: state.url }
        });
        return false;
      })
    );
  };
}

/**
 * Redirects `/admin` to the signed-in user's permission-derived default landing page (#92):
 * - Platform Admin / School Admin: `/admin/dashboard/default`
 * - Staff with document-management rights: `/admin/spaces`
 */
export const portalLandingGuard: CanActivateFn = () => {
  const session = inject(PortalSessionService);
  const router = inject(Router);

  return session.ensureLoaded().pipe(
    map(() => {
      const target = session.defaultLandingUrl();
      void router.navigateByUrl(target);
      return false;
    })
  );
};

/**
 * Allows any signed-in user with web portal access (Platform Admin, School Admin, or Staff with
 * document-management rights) to view and manage their own profile (#394).
 */
export const portalProfileGuard: CanActivateFn = (_route, state) => {
  const session = inject(PortalSessionService);
  const router = inject(Router);

  return session.ensureLoaded().pipe(
    map((user) => {
      if (!user) {
        void router.navigateByUrl('/admin/login');
        return false;
      }
      if (session.hasPortalAccess()) {
        return true;
      }
      void router.navigate(['/admin/forbidden'], {
        queryParams: { blocked: state.url }
      });
      return false;
    })
  );
};
