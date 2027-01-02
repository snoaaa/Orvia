import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { ADMIN_TYPE_STORAGE_KEY, AdminType } from 'src/app/admin/theme/layouts/admin-layout/navigation/navigation';

export function getAdminTypeFromStorage(): AdminType {
  const stored = (localStorage.getItem(ADMIN_TYPE_STORAGE_KEY) ?? '').trim().toLowerCase();
  return stored === 'school' ? 'school' : 'platform';
}

export const platformAdminGuard: CanActivateFn = () => {
  const router = inject(Router);
  const toast = inject(GoeyToastService, { optional: true });
  const i18n = inject(I18nService);

  const adminType = getAdminTypeFromStorage();

  if (adminType === 'school') {
    toast?.error(i18n.t('errors.pageForbiddenTitle'), {
      description: i18n.t('errors.rolesForbidden')
    });
    void router.navigate(['/admin/dashboard/default']);
    return false;
  }

  return true;
};

