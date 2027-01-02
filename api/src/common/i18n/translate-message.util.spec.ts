import { describe, expect, it } from 'vitest';
import { resolveRequestLocale } from './request-locale.util.js';
import { translateErrorBody, translateMessage } from './translate-message.util.js';

describe('resolveRequestLocale', () => {
  it.each([
    ['fr', 'fr'],
    ['en', 'en'],
    ['fr-CM', 'fr'],
    ['EN-us', 'en'],
    ['fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7', 'fr'],
    ['fr;q=0.4, en;q=0.8', 'en'],
    ['de, en;q=0.5', 'en'],
    ['fr;q=0, en;q=0.1', 'en'],
    ['de', null],
    ['*', null],
    ['fr;q=abc', null],
    ['', null],
    [undefined, null],
  ])('%s → %s', (header, expected) => {
    expect(resolveRequestLocale(header)).toBe(expected);
  });
});

describe('translateMessage', () => {
  it('translates a fixed message', () => {
    expect(translateMessage('Invalid credentials', 'fr')).toBe('Identifiants incorrects');
  });

  it('keeps the values of the message', () => {
    expect(translateMessage("Domain 'a.edu' overlaps 'b.edu', which belongs to another school", 'fr')).toBe(
      'Le domaine « a.edu » recoupe « b.edu », qui appartient à un autre établissement',
    );
  });

  it('keeps the name of the field first, for the forms', () => {
    expect(translateMessage('email must be an email', 'fr')).toBe('email : une adresse e-mail est attendue');
    expect(translateMessage('each value in tags must be a string', 'fr')).toBe('tags : un texte est attendu');
  });

  it('prefers the most precise sentence', () => {
    expect(translateMessage("All ids's elements must be unique", 'fr')).toBe('ids : la liste contient un doublon');
  });

  it('leaves English, unknown messages and other bodies alone', () => {
    expect(translateMessage('Invalid credentials', 'en')).toBe('Invalid credentials');
    expect(translateMessage('Invalid credentials', null)).toBe('Invalid credentials');
    expect(translateMessage('Something new', 'fr')).toBe('Something new');
    expect(translateErrorBody({ code: 1 }, 'fr')).toEqual({ code: 1 });
  });

  it('translates each line of a validation error', () => {
    expect(translateErrorBody(['name must be a string', 'name should not be empty'], 'fr')).toEqual([
      'name : un texte est attendu',
      'name : ce champ est obligatoire',
    ]);
  });
});
