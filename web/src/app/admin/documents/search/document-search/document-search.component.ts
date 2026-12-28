import { CommonModule, DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, ParamMap, Router, RouterModule } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, expand, finalize, merge, of, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { localizedDocType, localizedDocTypeByValue, localizedSpaceLanguage } from '../../shared/doc-i18n.util';
import {
  DOCUMENT_TYPE_OPTIONS,
  DocumentType,
  documentTypeOf
} from '../../space-documents/models/document.model';
import {
  SPACE_LANGUAGE_OPTIONS,
  SpaceEntity,
  SpaceLanguage
} from '../../spaces/models/space.model';
import { SpaceManagementService } from '../../spaces/services/space-management.service';
import { highlight } from '../models/highlight.util';
import {
  PaginatedSearchResults,
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
  SearchPassage,
  SearchQuery,
  SearchResult
} from '../models/search.model';
import { DocumentSearchService } from '../services/document-search.service';

/** How long an opened file stays available to its browser tab. */
const OPENED_FILE_URL_LIFETIME_MS = 60_000;
const SPACES_PAGE_SIZE = 100;
const NO_FILTERS = { spaceId: '', type: '', language: '', from: '', to: '' } as const;

/**
 * Corpus search for the people who manage documents (#282, §4.4, §4.5): passages grouped by document, opened at
 * their page. The search is kept in the address, so the results come back with the browser's Back button and a link
 * can be shared; the API decides what each person finds.
 */
@Component({
  selector: 'app-document-search',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, TranslatePipe],
  templateUrl: './document-search.component.html',
  styleUrls: ['./document-search.component.scss']
})
export class DocumentSearchComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly searchService = inject(DocumentSearchService);
  private readonly spaceService = inject(SpaceManagementService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly browserDocument = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  readonly i18n = inject(I18nService);

  readonly maxLength = SEARCH_MAX_LENGTH;
  readonly typeOptions = DOCUMENT_TYPE_OPTIONS;
  readonly languageOptions = SPACE_LANGUAGE_OPTIONS;
  readonly highlight = highlight;

  typeOptionLabel(type: string, fallback: string): string {
    return localizedDocTypeByValue(this.i18n, type, fallback);
  }

  languageOptionLabel(language: string): string {
    return localizedSpaceLanguage(this.i18n, language);
  }

  typeLabel(mimeType: string | null | undefined): string {
    return localizedDocType(this.i18n, mimeType);
  }

  readonly spaces = signal<SpaceEntity[]>([]);
  /** What the form shows. */
  readonly form = signal<Omit<SearchQuery, 'page'>>({ q: '', ...NO_FILTERS });
  readonly formError = signal('');
  /** The search the results belong to; null before the first one. */
  readonly searched = signal<SearchQuery | null>(null);
  readonly results = signal<PaginatedSearchResults | null>(null);
  readonly isLoading = signal(false);
  readonly errorMessage = signal('');
  /** Passages (or documents) whose file is being downloaded to open it. */
  readonly openingKeys = signal<ReadonlySet<string>>(new Set());

  readonly hasFilters = computed(() => {
    const form = this.form();
    return Object.keys(NO_FILTERS).some((key) => form[key as keyof typeof NO_FILTERS] !== '');
  });

  private readonly retry$ = new Subject<ParamMap>();

  constructor() {
    this.loadSpaces();
    // switchMap keeps only the answer of the latest search.
    merge(this.route.queryParamMap, this.retry$)
      .pipe(
        switchMap((params) => {
          const query = this.readQuery(params);
          const { page: _page, ...form } = query;
          this.form.set(form);
          this.errorMessage.set('');
          this.formError.set('');
          if (query.q.length < SEARCH_MIN_LENGTH) {
            this.searched.set(null);
            this.results.set(null);
            this.isLoading.set(false);
            return EMPTY;
          }
          this.searched.set(query);
          this.isLoading.set(true);
          return this.searchService.search(query).pipe(
            catchError((error: unknown) => {
              this.isLoading.set(false);
              this.results.set(null);
              this.errorMessage.set(this.searchService.searchError(error));
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed()
      )
      .subscribe((results) => {
        this.results.set(results);
        this.isLoading.set(false);
      });
  }

  setField<K extends keyof typeof NO_FILTERS | 'q'>(key: K, value: string): void {
    this.form.update((form) => ({ ...form, [key]: value }));
    this.formError.set('');
    // A filter applies at once to a search already made; the text waits for Enter or the button.
    if (key !== 'q' && this.searched()) this.submit();
  }

  submit(): void {
    const form = { ...this.form(), q: this.form().q.trim() };
    const isFr = this.i18n.locale() === 'fr';
    if (form.q.length < SEARCH_MIN_LENGTH) {
      this.formError.set(
        isFr
          ? `Saisissez au moins ${SEARCH_MIN_LENGTH} caractères.`
          : `Type at least ${SEARCH_MIN_LENGTH} characters.`
      );
      return;
    }
    if (form.from && form.to && form.from > form.to) {
      this.formError.set(
        isFr
          ? 'La date de début ne doit pas être postérieure à la date de fin.'
          : 'The first day must not be after the last day.'
      );
      return;
    }
    this.show({ ...form, page: 1 });
  }

  clearFilters(): void {
    this.form.update(({ q }) => ({ q, ...NO_FILTERS }));
    this.formError.set('');
    if (this.searched()) this.submit();
  }

  goToPage(page: number): void {
    const searched = this.searched();
    if (!searched || page < 1 || page > (this.results()?.totalPages ?? 1)) return;
    this.show({ ...searched, page });
    this.browserDocument.defaultView?.scrollTo?.({ top: 0 });
  }

  retry(): void {
    this.retry$.next(this.route.snapshot.queryParamMap);
  }

  /** Only a PDF opens at a page in the browser; the other files open at their start. */
  opensAtPage(result: SearchResult): boolean {
    return documentTypeOf(result.mimeType) === 'pdf';
  }

  openKey(result: SearchResult, passage?: SearchPassage): string {
    return passage ? `${result.documentId}:${result.passages.indexOf(passage)}` : result.documentId;
  }

  /**
   * Opens the file at the page of the passage. The tab opens right away (inside the click, so pop-up blockers
   * allow it) and receives the file once it is downloaded with the session's token.
   */
  open(result: SearchResult, passage?: SearchPassage): void {
    const key = this.openKey(result, passage);
    if (this.openingKeys().has(key)) return;
    const tab = this.browserDocument.defaultView?.open('', '_blank');
    if (!tab) {
      const isFr = this.i18n.locale() === 'fr';
      this.toast?.error(isFr ? 'Impossible d’ouvrir le document' : 'Could not open the document', {
        description: isFr
          ? 'Votre navigateur a bloqué le nouvel onglet. Veuillez autoriser les fenêtres contextuelles pour ce site.'
          : 'Your browser blocked the new tab. Please allow pop-ups for this site.'
      });
      return;
    }
    this.setOpening(key, true);
    let shown = false;
    this.searchService
      .getFile(result.documentId, passage?.versionId ?? result.versionId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.setOpening(key, false);
          // Failed, or the page was left before the file arrived: do not leave an empty tab behind.
          if (!shown) tab.close();
        })
      )
      .subscribe({
        next: (file) => {
          const url = URL.createObjectURL(file);
          tab.location.href =
            passage && this.opensAtPage(result) ? `${url}#page=${passage.pageNumber}` : url;
          shown = true;
          setTimeout(() => URL.revokeObjectURL(url), OPENED_FILE_URL_LIFETIME_MS);
        },
        error: (error: unknown) => {
          const isFr = this.i18n.locale() === 'fr';
          this.toast?.error(isFr ? 'Impossible d’ouvrir le document' : 'Could not open the document', {
            description: this.searchService.openError(error)
          });
        }
      });
  }

  private setOpening(key: string, opening: boolean): void {
    this.openingKeys.update((keys) => {
      const next = new Set(keys);
      if (opening) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  /** Puts the search in the address, which runs it; the same search again only needs a new request. */
  private show(query: SearchQuery): void {
    const queryParams = {
      q: query.q,
      ...Object.fromEntries(
        Object.keys(NO_FILTERS).map((key) => [key, query[key as keyof typeof NO_FILTERS] || null])
      ),
      page: query.page > 1 ? query.page : null
    };
    const searched = this.searched();
    if (
      searched &&
      JSON.stringify(this.ordered(searched)) === JSON.stringify(this.ordered(query))
    ) {
      this.retry();
      return;
    }
    void this.router.navigate([], { relativeTo: this.route, queryParams });
  }

  private ordered(query: SearchQuery): unknown[] {
    return [query.q, query.spaceId, query.type, query.language, query.from, query.to, query.page];
  }

  private readQuery(params: ParamMap): SearchQuery {
    const text = (key: string) => params.get(key)?.trim() ?? '';
    const oneOf = <T extends string>(key: string, options: readonly { value: T }[]) =>
      options.find((option) => option.value === text(key))?.value ?? '';
    const page = Number(text('page'));
    return {
      q: text('q').slice(0, SEARCH_MAX_LENGTH),
      spaceId: text('spaceId'),
      type: oneOf<DocumentType>('type', DOCUMENT_TYPE_OPTIONS),
      language: oneOf<SpaceLanguage>('language', SPACE_LANGUAGE_OPTIONS),
      from: text('from'),
      to: text('to'),
      page: Number.isInteger(page) && page > 0 ? page : 1
    };
  }

  /** Every space the user may see, for the filter. The search works without them. */
  private loadSpaces(): void {
    const page = (n: number) => this.spaceService.getSpaces({ page: n, limit: SPACES_PAGE_SIZE });
    page(1)
      .pipe(
        expand((res) =>
          res.page * res.limit < res.total && res.data.length > 0 ? page(res.page + 1) : EMPTY
        ),
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res) => {
        if (res) this.spaces.update((spaces) => [...spaces, ...res.data]);
      });
  }
}
