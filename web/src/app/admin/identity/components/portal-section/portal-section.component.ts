import { CommonModule } from '@angular/common';
import { Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { I18nService } from 'src/app/admin/core/i18n/i18n.service';
import { CardComponent } from 'src/app/admin/theme/shared/components/card/card.component';
import { PortalSessionService } from 'src/app/admin/identity/services/portal-session.service';

@Component({
  selector: 'app-portal-section',
  standalone: true,
  imports: [CommonModule, CardComponent],
  template: `
    <div class="row">
      <div class="col-12">
        <app-card [cardTitle]="sectionTitle">
          <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3 pb-3 border-bottom">
            <div>
              <span class="text-muted text-sm d-block">{{ sectionDescription }}</span>
              @if (session.activeSchoolName()) {
                <span class="badge bg-light-primary border border-primary mt-1">
                  {{ i18n.dict().common.scope }}: {{ session.activeSchoolName() }}
                </span>
              }
            </div>

            <div class="d-flex align-items-center gap-2 flex-wrap">
              @if (sectionId === 'schools' && session.hasPermission('schools:create')) {
                <button type="button" id="btn-create-school" class="btn btn-sm btn-primary">
                  <i class="ti ti-plus me-1"></i>{{ i18n.dict().notAllowed.createSchool }}
                </button>
              }
              @if (sectionId === 'schools' && session.hasPermission('schools:delete')) {
                <button type="button" id="btn-delete-school" class="btn btn-sm btn-light-danger">
                  <i class="ti ti-trash me-1"></i>{{ i18n.dict().notAllowed.deleteSchool }}
                </button>
              }
            </div>
          </div>

          <div class="table-responsive">
            <table class="table table-hover mb-0">
              <thead>
                <tr>
                  <th>{{ i18n.dict().notAllowed.colName }}</th>
                  @if (session.showSchoolColumn()) {
                    <th class="school-column">{{ i18n.dict().notAllowed.colSchool }}</th>
                  }
                  <th>{{ i18n.dict().notAllowed.colStatus }}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td [attr.colspan]="session.showSchoolColumn() ? 3 : 2" class="text-center py-4 text-muted">
                    {{
                      i18n.format(i18n.dict().notAllowed.showingForScope, {
                        title: sectionTitle.toLowerCase(),
                        scope: session.activeSchoolName() || i18n.dict().common.yourSchool
                      })
                    }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </app-card>
      </div>
    </div>
  `
})
export class PortalSectionComponent {
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);
  private readonly route = inject(ActivatedRoute, { optional: true });

  get sectionId(): string {
    return (this.route?.snapshot?.data?.['sectionId'] as string) || 'spaces';
  }

  get sectionTitle(): string {
    return (this.route?.snapshot?.data?.['title'] as string) || this.i18n.dict().nav.items.spaces;
  }

  get sectionDescription(): string {
    return (
      (this.route?.snapshot?.data?.['description'] as string) ||
      this.i18n.dict().notAllowed.portalSectionFallbackDesc
    );
  }
}
