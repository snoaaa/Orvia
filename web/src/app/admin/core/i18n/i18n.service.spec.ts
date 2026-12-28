import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, inject, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { accessSentence } from '../../documents/document-access/models/access-sentence.util';
import { ProfileService } from '../../identity/profile/services/profile.service';
import { PortalSessionService } from '../../identity/services/portal-session.service';
import { NavRightComponent } from '../../theme/layouts/admin-layout/nav-bar/nav-right/nav-right.component';
import {
  I18nService,
  LOCALE_STORAGE_KEY,
  interpolate,
  normalizeLocale,
  resolveInitialLocale
} from './i18n.service';
import { LanguageSwitcherComponent } from './language-switcher.component';
import { TranslatePipe } from './translate.pipe';
import { EN_TRANSLATIONS } from './translations.en';
import { FR_TRANSLATIONS } from './translations.fr';

@Component({
  standalone: true,
  imports: [TranslatePipe, LanguageSwitcherComponent],
  template: `
    <app-language-switcher [compact]="compact()" />
    <h1 id="heading">{{ 'audit.heading' | t }}</h1>
    <p id="summary">{{ 'docs.resultsSummaryMany' | t: { count: 3, q: 'budget' } }}</p>
  `
})
class TestI18nHostComponent {
  readonly i18n = inject(I18nService);
  readonly compact = signal(false);
}

function collectLeaves(
  obj: Record<string, unknown>,
  prefix = ''
): Array<{ key: string; value: string | readonly string[] }> {
  const out: Array<{ key: string; value: string | readonly string[] }> = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string' || Array.isArray(v)) {
      out.push({ key: path, value: v });
    } else if (v && typeof v === 'object') {
      out.push(...collectLeaves(v as Record<string, unknown>, path));
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
}

describe('I18nService, TranslatePipe & LanguageSwitcherComponent', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.lang = 'en';
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('normalizes supported locales and ignores unknown codes', () => {
    expect(normalizeLocale('fr')).toBe('fr');
    expect(normalizeLocale('fr-FR')).toBe('fr');
    expect(normalizeLocale('  FR-CA ')).toBe('fr');
    expect(normalizeLocale('en')).toBe('en');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('es-ES')).toBeNull();
    expect(normalizeLocale('')).toBeNull();
    expect(normalizeLocale(null)).toBeNull();
  });

  it('resolves initial locale from localStorage before navigator language', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-FR', 'fr']);
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    expect(resolveInitialLocale()).toBe('en');

    localStorage.clear();
    expect(resolveInitialLocale()).toBe('fr');
  });

  it('falls back to English when navigator has unsupported locales', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-DE']);
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('de');
    expect(resolveInitialLocale()).toBe('en');
  });

  it('switches locale, updates html lang, dateLocale, localStorage, and interpolates keys', async () => {
    await TestBed.configureTestingModule({}).compileComponents();
    const service = TestBed.inject(I18nService);
    service.setLocale('en');
    TestBed.flushEffects();

    expect(service.locale()).toBe('en');
    expect(service.dateLocale()).toBe('en-US');
    expect(document.documentElement.lang).toBe('en');
    expect(service.t('docs.openPageBtn', { page: 7 })).toBe('Open page 7');

    service.toggleLocale();
    TestBed.flushEffects();

    expect(service.locale()).toBe('fr');
    expect(service.dateLocale()).toBe('fr-FR');
    expect(document.documentElement.lang).toBe('fr');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('fr');
    expect(service.t('docs.openPageBtn', { page: 7 })).toBe('Ouvrir page 7');
    expect(service.t('missing.key.path')).toBe('missing.key.path');
    expect(interpolate('Hello {{name}} {{unknown}}', { name: 'Orvia' })).toBe(
      'Hello Orvia {{unknown}}'
    );
  });

  it('updates bound template translations and switcher state immediately without reload', async () => {
    await TestBed.configureTestingModule({
      imports: [TestI18nHostComponent]
    }).compileComponents();

    const fixture: ComponentFixture<TestI18nHostComponent> = TestBed.createComponent(TestI18nHostComponent);
    fixture.componentInstance.i18n.setLocale('en');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#heading')?.textContent?.trim()).toBe('Audit Trail');
    expect(el.querySelector('#summary')?.textContent?.trim()).toBe('3 documents for “budget”');
    expect(el.querySelector('#lang-switch-en')?.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('#lang-switch-fr')?.getAttribute('aria-pressed')).toBe('false');

    (el.querySelector('#lang-switch-fr') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(el.querySelector('#heading')?.textContent?.trim()).toBe("Journal d'audit");
    expect(el.querySelector('#summary')?.textContent?.trim()).toBe('3 documents pour « budget »');
    expect(el.querySelector('#lang-switch-fr')?.classList.contains('active')).toBe(true);
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('fr');

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();
    expect(el.querySelector('.orvia-lang-switcher')?.classList.contains('compact')).toBe(true);
  });

  it('switches language directly from the admin navbar switcher', async () => {
    const mockProfile = {
      updateProfile: vi.fn().mockReturnValue(of({})),
      uploadAvatar: vi.fn().mockReturnValue(of({})),
      removeAvatar: vi.fn().mockReturnValue(of({})),
      extractErrorMessage: vi.fn().mockReturnValue('err')
    };

    await TestBed.configureTestingModule({
      imports: [NavRightComponent],
      providers: [
        PortalSessionService,
        { provide: ProfileService, useValue: mockProfile },
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([])
      ]
    }).compileComponents();

    const session = TestBed.inject(PortalSessionService);
    session.user.set({
      id: 'u-1',
      email: 'admin@school.edu',
      fullName: 'Ada Lovelace',
      status: 'ACTIVE',
      role: 'SCHOOL_ADMIN',
      roles: ['SCHOOL_ADMIN'],
      permissions: ['users:read'],
      schoolIds: ['school-1'],
      schools: [{ id: 'school-1', name: 'Demo School' }],
      isPlatformAdmin: false,
      assignments: []
    });

    const fixture = TestBed.createComponent(NavRightComponent);
    const i18n = TestBed.inject(I18nService);
    i18n.setLocale('en');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#lang-switch-en')?.classList.contains('active')).toBe(true);

    (el.querySelector('#lang-switch-fr') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(i18n.locale()).toBe('fr');
    expect(el.querySelector('#lang-switch-fr')?.classList.contains('active')).toBe(true);
  });

  it('translates dynamic document access sentences into French and English', () => {
    const draft = { readable: false, targets: [] };
    expect(accessSentence(draft, undefined, 'en')).toBe('Draft: only document managers can see it.');
    expect(accessSentence(draft, undefined, 'fr')).toBe(
      'Brouillon : visible uniquement par les gestionnaires de documents.'
    );

    const audience = {
      readable: true,
      targets: [
        { type: 'school' as const, name: 'Lycée Orvia' },
        { type: 'group' as const, name: 'Terminale B' }
      ]
    };
    expect(accessSentence(audience, undefined, 'fr')).toBe(
      'Visible par tout le monde dans Lycée Orvia (sauf les parents et invités) et le groupe Terminale B.'
    );
  });

  it('keeps EN and FR translation dictionaries non-empty with identical keys and placeholders', () => {
    const enLeaves = collectLeaves(EN_TRANSLATIONS as unknown as Record<string, unknown>);
    const frLeaves = collectLeaves(FR_TRANSLATIONS as unknown as Record<string, unknown>);
    const frMap = new Map(frLeaves.map((entry) => [entry.key, entry.value]));

    expect(frLeaves.length).toBe(enLeaves.length);

    for (const { key, value: enVal } of enLeaves) {
      expect(frMap.has(key)).toBe(true);
      const frVal = frMap.get(key);
      if (Array.isArray(enVal)) {
        expect(Array.isArray(frVal)).toBe(true);
        expect((frVal as readonly string[]).length).toBe(enVal.length);
      } else {
        expect(typeof frVal).toBe('string');
        expect((enVal as string).trim().length).toBeGreaterThan(0);
        expect((frVal as string).trim().length).toBeGreaterThan(0);
        expect(extractPlaceholders(frVal as string)).toEqual(extractPlaceholders(enVal as string));
      }
    }
  });
});
