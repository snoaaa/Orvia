import type { ChatServiceError } from "./chat-helpers";

/** The translated sentences used below (`translations.chat`). */
export interface ChatErrorTexts {
  errorUnauthorized: string;
  errorForbidden: string;
  errorNotFound: string;
  errorTimeout: string;
  errorNetwork: string;
  errorValidation: string;
  errorGeneration: string;
}

/** What the API said about a refused request (4xx): already in the language of the app. Our own texts are not. */
function apiMessage(err: ChatServiceError): string | null {
  return err.status !== undefined && err.status >= 400 && err.status < 500 && err.message ? err.message : null;
}

/** Sentence shown when a question could not be asked or answered. */
export function chatErrorText(err: ChatServiceError, texts: ChatErrorTexts): string {
  switch (err.code) {
    case "unauthorized":
      return texts.errorUnauthorized;
    case "forbidden":
      return texts.errorForbidden;
    case "not_found":
      return texts.errorNotFound;
    case "timeout":
      return texts.errorTimeout;
    case "network":
      return texts.errorNetwork;
    case "validation":
      return texts.errorValidation;
    case "generation_failed":
      return texts.errorGeneration;
    default:
      return apiMessage(err) ?? texts.errorGeneration;
  }
}

/** Sentence shown when an action on a conversation (open more, rename, delete) fails. */
export function chatActionErrorText(err: ChatServiceError, texts: ChatErrorTexts, fallback: string): string {
  switch (err.code) {
    case "unauthorized":
      return texts.errorUnauthorized;
    case "timeout":
    case "network":
      return texts.errorNetwork;
    default:
      return apiMessage(err) ?? fallback;
  }
}
