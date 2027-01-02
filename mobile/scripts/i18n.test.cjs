"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { en } = require("../src/i18n/en.ts");
const { fr } = require("../src/i18n/fr.ts");
const { chatActionErrorText, chatErrorText } = require("../src/utils/chat-error-text.ts");
const { ChatServiceError } = require("../src/utils/chat-helpers.ts");
const { formatDateTime } = require("../src/utils/date-time.ts");
const { interpolate } = require("../src/utils/interpolate.ts");
const { getRequestLocale, pickSupportedLocale, setRequestLocale } = require("../src/utils/request-locale.ts");

function flatten(value, path = "") {
  if (typeof value === "string") return [[path, value]];
  return Object.entries(value).flatMap(([key, item]) => flatten(item, path ? `${path}.${key}` : key));
}

const valuesOf = (text) => [...new Set([...text.matchAll(/\{+(\w+)/g)].map((match) => match[1]))].sort();

describe("French and English texts (#305)", () => {
  it("have the same keys and use the same values", () => {
    const french = new Map(flatten(fr));
    const english = new Map(flatten(en));
    assert.deepEqual([...english.keys()].sort(), [...french.keys()].sort());
    for (const [key, text] of english) assert.deepEqual(valuesOf(text), valuesOf(french.get(key)), key);
  });

  it("are never empty, and have no '(s)' plural", () => {
    for (const [key, text] of [...flatten(fr), ...flatten(en)]) {
      assert.notEqual(text.trim(), "", key);
      assert.doesNotMatch(text, /[a-zé]\((s|e|es)\)/, key);
    }
  });
});

describe("interpolate", () => {
  it("fills the values and keeps the unknown ones visible", () => {
    assert.equal(interpolate("Étape {{n}} / {{total}}", { n: 1, total: 5 }), "Étape 1 / 5");
    assert.equal(interpolate("Étape {{n}} / {{total}}", { n: 1 }), "Étape 1 / {{total}}");
  });

  it("picks the singular or the plural like each language does", () => {
    const steps = (texts, locale) => [0, 1, 2].map((count) => interpolate(texts.ar.stepCount, { count }, locale));
    assert.deepEqual(steps(fr, "fr"), ["0 étape", "1 étape", "2 étapes"]);
    assert.deepEqual(steps(en, "en"), ["0 steps", "1 step", "2 steps"]);
  });
});

describe("language of the app", () => {
  it("starts in the first language of the phone that the app speaks, else in French", () => {
    assert.equal(pickSupportedLocale(["fr"]), "fr");
    assert.equal(pickSupportedLocale(["en", "fr"]), "en");
    assert.equal(pickSupportedLocale(["de", "en"]), "en");
    assert.equal(pickSupportedLocale(["de", null]), "fr");
    assert.equal(pickSupportedLocale([]), "fr");
  });

  it("is the one sent to the API", () => {
    assert.equal(getRequestLocale(), "fr");
    setRequestLocale("en");
    assert.equal(getRequestLocale(), "en");
    setRequestLocale("fr");
  });

  it("gives the dates their usual form", () => {
    const date = new Date(2027, 0, 2, 19, 48);
    assert.match(formatDateTime(date, "fr"), /2 janv\. 2027.*19:48/);
    assert.match(formatDateTime(date, "en"), /Jan 2, 2027.*7:48/);
  });
});

describe("chat errors", () => {
  const failed = (code, message, status) => new ChatServiceError(code, message, { status });

  it("never shows our own English texts", () => {
    assert.equal(chatErrorText(failed("network", "Could not reach the Orvia server."), fr.chat), fr.chat.errorNetwork);
    assert.equal(chatErrorText(failed("server", "Unexpected chat error"), fr.chat), fr.chat.errorGeneration);
    assert.equal(chatErrorText(failed("server", "Request failed with status 502", 502), fr.chat), fr.chat.errorGeneration);
    assert.equal(chatActionErrorText(failed("timeout", "The request timed out."), fr.chat, "x"), fr.chat.errorNetwork);
    assert.equal(chatActionErrorText(failed("server", "boom"), fr.chat, "Impossible."), "Impossible.");
  });

  it("shows what the API explains, already in the language of the app", () => {
    const limited = failed("server", "Trop de questions. Réessayez dans 12 s.", 429);
    assert.equal(chatErrorText(limited, fr.chat), "Trop de questions. Réessayez dans 12 s.");
    assert.equal(chatActionErrorText(failed("not_found", "Introuvable", 404), fr.chat, "x"), "Introuvable");
  });
});
