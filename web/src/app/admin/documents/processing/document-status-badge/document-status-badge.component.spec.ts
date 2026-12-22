import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DocumentStatusBadgeComponent } from './document-status-badge.component';

describe('DocumentStatusBadgeComponent', () => {
  let fixture: ComponentFixture<DocumentStatusBadgeComponent>;

  const element = (): HTMLElement => fixture.nativeElement as HTMLElement;

  function render(inputs: {
    status?: string | null;
    statusError?: string | null;
    interactive?: boolean;
  }) {
    fixture = TestBed.createComponent(DocumentStatusBadgeComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DocumentStatusBadgeComponent]
    }).compileComponents();
  });

  it('shows the status, animated while processing', () => {
    render({ status: 'ocr' });
    expect(element().textContent).toContain('OCR');
    expect(element().querySelector('.status-spinner')).not.toBeNull();

    render({ status: 'available' });
    expect(element().querySelector('.status-spinner')).toBeNull();
  });

  it('gives the failure reason to the eye and to screen readers', () => {
    render({ status: 'error', statusError: 'Page 3 is unreadable' });
    expect(element().querySelector('.status-badge')?.getAttribute('title')).toBe(
      'Page 3 is unreadable'
    );
    expect(element().querySelector('.visually-hidden')?.textContent).toContain(
      'Page 3 is unreadable'
    );
  });

  it('is a button that opens the details when interactive', () => {
    render({ status: 'error', statusError: 'Bad file', interactive: true });
    const pressed = vi.fn();
    fixture.componentInstance.pressed.subscribe(pressed);
    const button = element().querySelector('button') as HTMLButtonElement;
    expect(button.getAttribute('aria-label')).toBe(
      'Status: Error (Bad file). Show processing details'
    );
    button.click();
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it('is plain text when not interactive, and says when there is no file', () => {
    render({ status: 'pending' });
    expect(element().querySelector('button')).toBeNull();
    render({ status: null, interactive: true });
    expect(element().textContent).toContain('No file');
    expect(element().querySelector('button')).toBeNull();
  });
});
