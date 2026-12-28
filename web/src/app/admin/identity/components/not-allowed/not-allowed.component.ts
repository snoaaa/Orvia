import { CommonModule } from '@angular/common';
import { Component, computed, inject } from '@angular/core';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { CardComponent } from 'src/app/admin/theme/shared/components/card/card.component';
import { hasLimitedDocumentPortal } from 'src/app/admin/theme/layouts/admin-layout/navigation/navigation';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';

@Component({
  selector: 'app-not-allowed',
  standalone: true,
  imports: [CommonModule, RouterModule, CardComponent],
  template: `
    <div class="row justify-content-center mt-4">
      <div class="col-md-8 col-lg-6">
        <app-card [cardTitle]="i18n.dict().notAllowed.cardTitle">
          <div class="py-4 text-center">
            <div
              class="d-inline-flex align-items-center justify-content-center rounded-circle bg-light-danger text-danger mb-3"
              style="width: 56px; height: 56px"
            >
              <i class="ti ti-lock-access" style="font-size: 26px"></i>
            </div>
            <h4 class="mb-2">{{ i18n.dict().notAllowed.heading }}</h4>
            <p class="text-muted mb-4">
              {{ i18n.dict().notAllowed.bodyPrefix }}
              @if (blockedUrl) {
                <code>{{ blockedUrl }}</code>
              } @else {
                <span>{{ i18n.dict().notAllowed.portalSectionFallback }}</span>
              }
              .
            </p>
            @if (documentStaff()) {
              <p class="text-muted mb-4" id="document-staff-scope">
                {{ i18n.dict().notAllowed.documentStaffPrefix }}
                <strong>{{ i18n.dict().nav.items.spaces }}</strong>,
                <strong>{{ i18n.dict().nav.items.documents }}</strong>
                {{ i18n.dict().auth.termsAnd }}
                <strong>{{ i18n.dict().nav.items.search }}</strong>{{ i18n.dict().notAllowed.documentStaffSuffix }}
              </p>
            }
            <a [routerLink]="[session.defaultLandingUrl()]" class="btn btn-primary">
              {{
                session.defaultLandingUrl().includes('spaces')
                  ? i18n.dict().notAllowed.returnToSpaces
                  : i18n.dict().notAllowed.returnToDashboard
              }}
            </a>
          </div>
        </app-card>
      </div>
    </div>
  `
})
export class NotAllowedComponent {
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);
  private readonly route = inject(ActivatedRoute, { optional: true });

  /** Staff who only manage documents are told which pages they have (#277). */
  readonly documentStaff = computed(() =>
    hasLimitedDocumentPortal(this.session.activePermissions())
  );

  get blockedUrl(): string | null {
    return this.route?.snapshot?.queryParamMap?.get('blocked') ?? null;
  }
}
