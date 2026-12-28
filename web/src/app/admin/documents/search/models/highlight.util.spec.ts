import { highlight } from './highlight.util';

const marked = (text: string, query: string, max?: number) =>
  highlight(text, query, max)
    .filter((part) => part.match)
    .map((part) => part.text);
const whole = (text: string, query: string, max?: number) =>
  highlight(text, query, max)
    .map((part) => part.text)
    .join('');

describe('highlight (#282)', () => {
  it('marks the searched words, ignoring case and accents', () => {
    expect(highlight('La Carte étudiante perdue', 'carte etudiante')).toEqual([
      { text: 'La ', match: false },
      { text: 'Carte', match: true },
      { text: ' ', match: false },
      { text: 'etudiante'.replace('e', 'é'), match: true },
      { text: ' perdue', match: false }
    ]);
    expect(marked('Une école', "l'ÉCOLE")).toEqual(['école']);
  });

  it('matches from the start of a word and skips very short words', () => {
    expect(marked('Il écarte les cartes de la salle', 'la carte')).toEqual(['carte']);
    expect(marked('Le TD de la salle B2', 'TD')).toEqual(['TD']);
    expect(marked('Une carte étudiante', 'car carte')).toEqual(['carte']);
  });

  it('keeps the text when nothing matches, and takes special characters literally', () => {
    expect(highlight('Plain text', 'other')).toEqual([{ text: 'Plain text', match: false }]);
    expect(highlight('C++ (2024) notes', '(.*)')).toEqual([
      { text: 'C++ (2024) notes', match: false }
    ]);
    expect(highlight('', 'word')).toEqual([]);
  });

  it('cuts a long passage around the first match', () => {
    const text = `${'before '.repeat(100)}target ${'after '.repeat(100)}`;
    const shown = whole(text, 'target', 200);
    expect(shown.startsWith('…before')).toBe(true);
    expect(shown.endsWith('…')).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(202);
    expect(marked(text, 'target', 200)).toEqual(['target']);
    expect(whole(text, 'missing', 200).startsWith('before')).toBe(true);
  });

  it('shows the end of a passage whose match is last', () => {
    const shown = whole(`${'before '.repeat(100)}target`, 'target', 200);
    expect(shown.endsWith('target')).toBe(true);
    expect(shown.length).toBe(201);
  });
});
