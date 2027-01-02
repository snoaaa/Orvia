"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { isSuspendedAccountMessage } = require("../src/utils/account-status.ts");

describe("suspended account message detection (#134)", () => {
  it("recognises the API's 403 message", () => {
    assert.equal(isSuspendedAccountMessage("Account suspended"), true);
    assert.equal(isSuspendedAccountMessage("account is suspended"), true);
    assert.equal(isSuspendedAccountMessage("Your account has been suspended."), true);
    assert.equal(
      isSuspendedAccountMessage("Your account has been suspended. Please contact your school administrator."),
      true,
    );
  });

  it("recognises it in French too (#305)", () => {
    for (const message of [
      "Compte suspendu",
      "Le compte est suspendu",
      "Votre compte a été suspendu. Contactez l'administrateur de votre établissement.",
    ]) {
      assert.equal(isSuspendedAccountMessage(message), true, message);
    }
    assert.equal(isSuspendedAccountMessage("Compte non activé"), false);
  });

  it("ignores unrelated API errors and non-strings", () => {
    assert.equal(isSuspendedAccountMessage("Invalid credentials"), false);
    assert.equal(isSuspendedAccountMessage("Account not activated"), false);
    assert.equal(isSuspendedAccountMessage("Authentication failed"), false);
    assert.equal(isSuspendedAccountMessage("Session has ended"), false);
    assert.equal(isSuspendedAccountMessage("School is deactivated"), false);
    assert.equal(isSuspendedAccountMessage(""), false);
    assert.equal(isSuspendedAccountMessage(null), false);
    assert.equal(isSuspendedAccountMessage(undefined), false);
    assert.equal(isSuspendedAccountMessage(403), false);
  });
});
