import { HttpClient, HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from 'src/environments/environment';
import { SpaceDocumentService } from '../../documents/space-documents/services/space-document.service';
import { localizedFailureReason } from '../../documents/shared/doc-i18n.util';
import { formatDuration } from '../../documents/processing/models/processing.model';
import { RoleManagementService } from '../../identity/roles/services/role-management.service';
import { formatLatency, formatRate } from '../../metrics/rag-metrics/rag-metrics.service';
import { formatDecimal, formatFileSize } from './format.util';
import { I18nService, interpolate } from './i18n.service';
import { localeInterceptor } from './locale.interceptor';
import { EN_TRANSLATIONS } from './translations.en';
import { FR_TRANSLATIONS } from './translations.fr';

/** Spaces of `toLocaleString` are narrow or non-breaking ones. */
const plain = (text: string) => text.replace(/\s/g, ' ');

function flatten(value: unknown, path = ''): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => flatten(item, path ? `${path}.${key}` : key));
}

const valuesOf = (text: string) => [
  ...new Set([...text.matchAll(/\{\{(\w+)/g)].map((match) => match[1]))
].sort();

describe('texts in French and English (#305)', () => {
  it('uses the same values in both languages', () => {
    const french = new Map(flatten(FR_TRANSLATIONS));
    const different = flatten(EN_TRANSLATIONS).filter(
      ([key, text]) => valuesOf(text).join() !== valuesOf(french.get(key) ?? '').join()
    );
    expect(different).toEqual([]);
  });

  it('has no "(s)" plural left', () => {
    const texts = [...flatten(EN_TRANSLATIONS), ...flatten(FR_TRANSLATIONS)];
    expect(texts.filter(([, text]) => /[a-zé]\((s|e|es)\)/.test(text))).toEqual([]);
  });

  it('picks the singular or the plural like each language does', () => {
    const text = '{{count}} {{count|one|many}}';
    expect([0, 1, 2].map((count) => interpolate(text, { count }, 'en'))).toEqual(['0 many', '1 one', '2 many']);
    expect([0, 1, 2].map((count) => interpolate(text, { count }, 'fr'))).toEqual(['0 one', '1 one', '2 many']);
    expect(interpolate(text, { count: '1 234' }, 'fr')).toBe('1 234 many');
  });

  it('writes numbers, sizes and durations the way each language does', () => {
    expect(formatDecimal(1234.56, 'en')).toBe('1,234.6');
    expect(plain(formatDecimal(1234.56, 'fr'))).toBe('1 234,6');
    expect(formatFileSize(1_572_864, 'en')).toBe('1.5 MB');
    expect(formatFileSize(1_572_864, 'fr')).toBe('1,5 Mo');
    expect(formatFileSize(300, 'fr')).toBe('300 o');
    expect(formatDuration(3420, 'fr')).toBe('3,4 s');
    expect(formatLatency(2100, 'fr')).toBe('2,1 s');
    expect(plain(formatRate(0.025, 'fr'))).toBe('2,5 %');
  });

  describe('with the portal in French', () => {
    let http: HttpTestingController;

    beforeEach(() => {
      TestBed.configureTestingModule({
        providers: [provideHttpClient(withInterceptors([localeInterceptor])), provideHttpClientTesting()]
      });
      TestBed.inject(I18nService).setLocale('fr');
      http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => {
      http.verify();
      localStorage.clear();
    });

    it('asks the API for its messages in that language, and nobody else', () => {
      const client = TestBed.inject(HttpClient);
      client.get(`${environment.apiUrl}/spaces`).subscribe();
      expect(http.expectOne(`${environment.apiUrl}/spaces`).request.headers.get('Accept-Language')).toBe('fr');

      TestBed.inject(I18nService).setLocale('en');
      client.get(`${environment.apiUrl}/spaces`).subscribe();
      expect(http.expectOne(`${environment.apiUrl}/spaces`).request.headers.get('Accept-Language')).toBe('en');

      client.get('https://example.org/file').subscribe();
      expect(http.expectOne('https://example.org/file').request.headers.has('Accept-Language')).toBe(false);
    });

    it('explains its own errors in French', () => {
      const documents = TestBed.inject(SpaceDocumentService);
      expect(documents.errorMessage(new HttpErrorResponse({ status: 401 }), '')).toBe(
        'Votre session a expiré. Reconnectez-vous.'
      );
      const error = new HttpErrorResponse({
        status: 400,
        error: { message: ['title : ce champ est obligatoire', 'Le titre du document ne peut pas être vide'] }
      });
      expect(documents.formErrors(error).fields.title).toBe('Ce champ est obligatoire');
    });

    it('explains why a document failed', () => {
      const i18n = TestBed.inject(I18nService);
      const reason = '[RAG_PDF_ENCRYPTED] PDF is encrypted and requires a password';
      expect(localizedFailureReason(i18n, reason)).toBe('Ce PDF est protégé par un mot de passe. (RAG_PDF_ENCRYPTED)');
      expect(localizedFailureReason(i18n, '[RAG_NEW] x')).toContain('problème technique. (RAG_NEW)');
      expect(localizedFailureReason(i18n, 'Simulated')).toBe('Simulated');
      expect(localizedFailureReason(i18n, null)).toBeNull();
      i18n.setLocale('en');
      expect(localizedFailureReason(i18n, reason)).toBe(reason);
    });

    it('describes the permissions in French, and keeps the text of the API for an unknown one', () => {
      const categories = TestBed.inject(RoleManagementService).groupPermissions([
        { code: 'users:invite', description: 'Send invitations to new users' },
        { code: 'users:other', description: 'Something new' }
      ]);
      const users = categories.find((category) => category.key === 'users');
      expect(users?.title).toBe('Utilisateurs');
      expect(users?.permissions.map((permission) => permission.description)).toEqual([
        'Inviter de nouveaux utilisateurs',
        'Something new'
      ]);
    });
  });
});
