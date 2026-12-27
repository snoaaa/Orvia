import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { GoeyToastService } from 'goey-toast-angular';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { SpaceManagementService } from '../../spaces/services/space-management.service';
import { PaginatedSearchResults, SearchResult } from '../models/search.model';
import { DocumentSearchService } from '../services/document-search.service';
import { DocumentSearchComponent } from './document-search.component';

const result = (over: Partial<SearchResult> = {}): SearchResult => ({
  documentId: 'd1',
  title: 'Student handbook',
  spaceId: 'sp1',
  spaceName: 'School life',
  schoolName: 'School A',
  versionId: 'v2',
  mimeType: 'application/pdf',
  createdAt: '2026-12-01T10:00:00Z',
  passageCount: 1,
  passages: [
    {
      versionId: 'v2',
      pageNumber: 14,
      pageOrImageId: 'page-14',
      sectionTitle: 'Lost cards',
      excerpt: 'A lost card costs 2000 F <img src=x>.'
    }
  ],
  ...over
});
const found = (data: SearchResult[], over: Partial<PaginatedSearchResults> = {}) => ({
  data,
  total: data.length,
  page: 1,
  limit: 10,
  totalPages: data.length ? 1 : 0,
  ...over
});

describe('DocumentSearchComponent (#282)', () => {
  let harness: RouterTestingHarness;
  let component: DocumentSearchComponent;
  const search = vi.fn();
  const getFile = vi.fn();
  const getSpaces = vi.fn();
  const toastError = vi.fn();

  const element = () => harness.routeNativeElement as HTMLElement;
  const text = (selector: string) =>
    element().querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
  const url = () => TestBed.inject(Router).url;

  async function open(address: string): Promise<void> {
    harness = await RouterTestingHarness.create();
    component = await harness.navigateByUrl(address, DocumentSearchComponent);
    harness.detectChanges();
  }
  async function settle(): Promise<void> {
    await harness.fixture.whenStable();
    harness.detectChanges();
  }

  beforeEach(() => {
    vi.resetAllMocks();
    search.mockReturnValue(of(found([result()])));
    getSpaces.mockReturnValue(
      of({ data: [{ id: 'sp1', name: 'School life' }], total: 1, page: 1, limit: 100 })
    );
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'search', component: DocumentSearchComponent }]),
        {
          provide: DocumentSearchService,
          useValue: {
            search,
            getFile,
            searchError: () => 'The search failed.',
            openError: () => 'Gone.'
          }
        },
        { provide: SpaceManagementService, useValue: { getSpaces } },
        { provide: GoeyToastService, useValue: { error: toastError } }
      ]
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('waits for a search before asking the API', async () => {
    await open('/search');
    expect(search).not.toHaveBeenCalled();
    expect(element().querySelector('#search-start')).not.toBeNull();

    component.setField('q', ' a ');
    component.submit();
    harness.detectChanges();
    expect(search).not.toHaveBeenCalled();
    expect(text('#corpus-search-error')).toBe('Type at least 2 characters.');
  });

  it('keeps the search in the address and shows the passages highlighted', async () => {
    await open('/search');
    component.setField('type', 'pdf');
    component.setField('q', 'lost card');
    component.submit();
    await settle();

    expect(url()).toBe('/search?q=lost%20card&type=pdf');
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0]).toMatchObject({ q: 'lost card', type: 'pdf', page: 1 });
    expect(text('#search-summary')).toBe('1 document for “lost card”');
    const marks = [...element().querySelectorAll('.search-passage mark')].map((m) => m.textContent);
    expect(marks).toEqual(['lost', 'card']);
    expect(text('.search-passage')).toContain('A lost card costs 2000 F <img src=x>.');
    expect(element().querySelector('.search-passage img')).toBeNull();
    expect(text('.search-open')).toBe('Open page 14');
  });

  it('adds no space inside a word that is only partly highlighted', async () => {
    const [passage] = result().passages;
    search.mockReturnValue(
      of(
        found([result({ title: 'Cards', passages: [{ ...passage, excerpt: 'Lost cards: ask.' }] })])
      )
    );
    await open('/search?q=card');
    expect(element().querySelector('.search-result h5')?.textContent).toBe('Cards');
    expect(element().querySelector('.search-passage .passage-text')?.textContent).toBe(
      'Lost cards: ask.'
    );
  });

  it('restores a search from its address, ignoring values it does not know', async () => {
    await open('/search?q=card&type=virus&language=fr&page=2');
    expect(search.mock.calls[0][0]).toEqual({
      q: 'card',
      spaceId: '',
      type: '',
      language: 'fr',
      from: '',
      to: '',
      page: 2
    });
    expect(component.form().q).toBe('card');
  });

  it('applies a filter at once to a search already made, from the first page', async () => {
    await open('/search?q=card&page=2');
    component.setField('spaceId', 'sp1');
    await settle();
    expect(search.mock.lastCall?.[0]).toMatchObject({ q: 'card', spaceId: 'sp1', page: 1 });

    component.clearFilters();
    await settle();
    expect(url()).toBe('/search?q=card');
  });

  it('refuses days in the wrong order', async () => {
    await open('/search?q=card&from=2026-12-10');
    component.setField('to', '2026-12-01');
    harness.detectChanges();
    expect(search).toHaveBeenCalledTimes(1);
    expect(text('#corpus-search-error')).toContain('first day');
  });

  it('searches again when the same search is submitted', async () => {
    await open('/search?q=card');
    component.submit();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('shows only the answer of the latest search', async () => {
    const slow = new Subject<PaginatedSearchResults>();
    search.mockReturnValueOnce(slow);
    await open('/search?q=old');
    expect(text('#search-summary')).toBe('Searching...');
    component.setField('q', 'new');
    component.submit();
    await settle();
    slow.next(found([]));
    harness.detectChanges();
    expect(text('#search-summary')).toBe('1 document for “new”');
  });

  it('says when nothing is found, and moves between pages', async () => {
    search.mockReturnValueOnce(of(found([])));
    await open('/search?q=nothing');
    expect(text('#search-empty')).toContain('Nothing found for “nothing”.');

    search.mockReturnValue(of(found([result()], { total: 12, totalPages: 2 })));
    component.submit();
    harness.detectChanges();
    (element().querySelector('#search-next') as HTMLButtonElement).click();
    await settle();
    expect(url()).toBe('/search?q=nothing&page=2');
  });

  it('shows an error with a retry', async () => {
    search.mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 503 })));
    await open('/search?q=card');
    expect(text('#search-error')).toContain('The search failed.');
    (element().querySelector('#search-error button') as HTMLButtonElement).click();
    harness.detectChanges();
    expect(element().querySelector('#search-error')).toBeNull();
    expect(element().querySelectorAll('.search-result').length).toBe(1);
  });

  it('still searches when the spaces cannot be loaded', async () => {
    getSpaces.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    await open('/search?q=card');
    expect(element().querySelectorAll('.search-result').length).toBe(1);
  });

  describe('opening a result', () => {
    const tab = { location: { href: '' }, close: vi.fn() };

    beforeEach(() => {
      tab.location.href = '';
      vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:file');
      getFile.mockReturnValue(of(new Blob(['%PDF'])));
    });

    it('opens a PDF at the page of the passage, in the version it was read in', async () => {
      await open('/search?q=card');
      (element().querySelector('.search-open') as HTMLButtonElement).click();
      expect(getFile).toHaveBeenCalledWith('d1', 'v2');
      expect(tab.location.href).toBe('blob:file#page=14');
      expect(tab.close).not.toHaveBeenCalled();
    });

    it('opens other files, and documents found by title, at their start', async () => {
      search.mockReturnValue(
        of(found([result({ mimeType: 'image/png' }), result({ documentId: 'd2', passages: [] })]))
      );
      await open('/search?q=card');
      const buttons = element().querySelectorAll<HTMLButtonElement>('.search-open');
      expect([...buttons].map((b) => b.textContent?.trim())).toEqual(['Open', 'Open']);
      buttons[0].click();
      expect(tab.location.href).toBe('blob:file');
      buttons[1].click();
      expect(getFile).toHaveBeenLastCalledWith('d2', 'v2');
      expect(element().textContent).toContain('Found by its title or its tags.');
    });

    it('closes the empty tab and says why when the file does not open', async () => {
      getFile.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 404 })));
      await open('/search?q=card');
      (element().querySelector('.search-open') as HTMLButtonElement).click();
      expect(tab.close).toHaveBeenCalled();
      expect(toastError).toHaveBeenCalledWith('Could not open the document', {
        description: 'Gone.'
      });
    });

    it('disables the button while the file loads', async () => {
      getFile.mockReturnValue(NEVER);
      await open('/search?q=card');
      const button = element().querySelector('.search-open') as HTMLButtonElement;
      button.click();
      harness.detectChanges();
      expect(button.disabled).toBe(true);
    });
  });
});
