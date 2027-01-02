import { CommonModule } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { EMPTY, catchError, map, switchMap } from 'rxjs';
import { sessionGrantsInSchool } from '../../../documents/shared/api-permissions.util';
import { I18nService } from '../../../core/i18n/i18n.service';
import { PortalSessionService } from '../../services/portal-session.service';
import {
  SCHOOL_FEATURE_OPTIONS,
  SCHOOL_SETTING_CONTACT_EMAIL,
  SCHOOL_SETTING_FEATURES,
  SCHOOL_SETTING_MAX_USERS,
  SCHOOL_STATUS_ACTIVE,
  SchoolEntity
} from '../models/school.model';
import { SchoolManagementService } from '../services/school-management.service';

interface SettingEntry {
  key: string;
  value: string;
}

/**
 * Read-only school details page (`GET /schools/{id}`).
 *
 * Shows everything the API returns for a school the signed-in admin may read: status, allowed email domains,
 * limits/capabilities stored in `settings` and timestamps. Editing stays on the dedicated edit page and keeps
 * its own `schools:update` guard; the platform-only status actions remain on the list.
 */
@Component({
  selector: 'app-school-detail',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './school-detail.component.html',
  styleUrls: ['./school-detail.component.scss']
})
export class SchoolDetailComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly schoolService = inject(SchoolManagementService);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly featureOptions = SCHOOL_FEATURE_OPTIONS;

  readonly schoolId = signal<string>('');
  readonly school = signal<SchoolEntity | null>(null);
  readonly isLoading = signal<boolean>(true);
  readonly loadError = signal<string>('');

  /** `schools:update` in this school: the platform admin, or a school admin on their own school. */
  readonly canEdit = computed<boolean>(() => {
    const id = this.schoolId();
    return id.length > 0 && sessionGrantsInSchool(this.session, id, 'schools:update');
  });

  readonly domains = computed<string[]>(() => {
    const school = this.school();
    if (!school) return [];
    if (school.domains?.length) return school.domains;
    return (school.allowedDomains ?? '')
      .split(',')
      .map((domain) => domain.trim())
      .filter((domain) => domain.length > 0);
  });

  readonly enabledFeatures = computed<string[]>(() => {
    const raw = this.school()?.settings?.[SCHOOL_SETTING_FEATURES];
    if (!Array.isArray(raw)) return [];
    return raw.filter((key): key is string => typeof key === 'string');
  });

  readonly maxUsers = computed<string | null>(() => {
    const value = this.school()?.settings?.[SCHOOL_SETTING_MAX_USERS];
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'string' && value.trim()) return value.trim();
    return null;
  });

  readonly contactEmail = computed<string | null>(() => {
    const value = this.school()?.settings?.[SCHOOL_SETTING_CONTACT_EMAIL];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  });

  /** Settings keys the portal does not interpret, shown as raw key/value pairs. */
  readonly otherSettings = computed<SettingEntry[]>(() => {
    const settings = this.school()?.settings;
    if (!settings) return [];
    const known = new Set<string>([
      SCHOOL_SETTING_MAX_USERS,
      SCHOOL_SETTING_CONTACT_EMAIL,
      SCHOOL_SETTING_FEATURES
    ]);
    return Object.keys(settings)
      .filter((key) => !known.has(key))
      .sort()
      .map((key) => ({ key, value: this.formatSettingValue(settings[key]) }));
  });

  ngOnInit(): void {
    this.loadSchool();
  }

  loadSchool(): void {
    this.isLoading.set(true);
    this.loadError.set('');
    this.route.paramMap
      .pipe(
        map((params) => params.get('id') ?? ''),
        switchMap((id) => {
          this.schoolId.set(id);
          if (!id) {
            this.loadError.set(this.i18n.dict().schools.loadFailed);
            this.isLoading.set(false);
            return EMPTY;
          }
          return this.schoolService.getSchoolById(id).pipe(
            catchError((error) => {
              this.loadError.set(
                this.schoolService.extractErrorMessage(error, this.i18n.dict().schools.loadFailed)
              );
              this.isLoading.set(false);
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((school) => {
        this.school.set(school);
        this.isLoading.set(false);
      });
  }

  statusLabel(status?: string): string {
    const low = (status || '').toLowerCase();
    const c = this.i18n.dict().common;
    if (low === 'active') return c.active;
    if (low === 'deactivated') return c.deactivated;
    return status ?? '';
  }

  getStatusBadgeClass(status?: string): string {
    return (status || '').toLowerCase() === SCHOOL_STATUS_ACTIVE ? 'bg-success' : 'bg-danger';
  }

  isDeactivated(): boolean {
    return (this.school()?.status ?? '').toLowerCase() !== SCHOOL_STATUS_ACTIVE;
  }

  featureLabel(key: string): string {
    const option = this.featureOptions.find((entry) => entry.key === key);
    return option ? this.i18n.dict().schoolFeatures[option.key].label : key;
  }

  featureDescription(key: string): string {
    const option = this.featureOptions.find((entry) => entry.key === key);
    return option ? this.i18n.dict().schoolFeatures[option.key].description : '';
  }

  private formatSettingValue(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
}
