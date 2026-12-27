import { AccessAudience, accessSentence } from './access-sentence.util';

const visibleTo = (...targets: AccessAudience['targets']) => ({ readable: true, targets });

describe('accessSentence (#277)', () => {
  it('says a document without target is a draft', () => {
    expect(accessSentence(visibleTo())).toBe('Draft: only document managers can see it.');
  });

  it('says a school-wide document does not reach parents and guests', () => {
    expect(accessSentence(visibleTo({ type: 'school', name: 'School A' }))).toBe(
      'Visible to everyone at School A (except parents and guests).'
    );
  });

  it('includes parents and guests when their role is a target too, and skips roles the school covers', () => {
    expect(
      accessSentence(
        visibleTo(
          { type: 'school', name: 'School A' },
          { type: 'role', name: 'STAFF' },
          { type: 'role', name: 'PARENT_GUEST' }
        )
      )
    ).toBe('Visible to everyone at School A.');
  });

  it('keeps the classes and people named next to the school: they may be parents or guests', () => {
    expect(
      accessSentence(
        visibleTo({ type: 'school', name: 'School A' }, { type: 'user', name: 'Awa Diallo' })
      )
    ).toBe('Visible to everyone at School A (except parents and guests) and Awa Diallo.');
  });

  it('names roles, classes, groups and people', () => {
    expect(
      accessSentence(
        visibleTo(
          { type: 'role', name: 'STAFF' },
          { type: 'role', name: 'LIBRARIAN' },
          { type: 'class', name: '6e A' },
          { type: 'group', name: 'Robotics' },
          { type: 'user', name: 'Awa Diallo' }
        )
      )
    ).toBe('Visible to staff, the role LIBRARIAN, class 6e A, group Robotics and Awa Diallo.');
  });

  it('shortens a long list', () => {
    const classes = ['A', 'B', 'C', 'D', 'E'].map((name) => ({ type: 'class' as const, name }));
    expect(accessSentence(visibleTo(...classes), 3)).toBe(
      'Visible to class A, class B, class C and 2 more.'
    );
  });

  it('says readers do not see the document before a version is available', () => {
    expect(accessSentence({ readable: false, targets: [{ type: 'role', name: 'STUDENT' }] })).toBe(
      'Only document managers until a version is available, then visible to students.'
    );
  });
});
