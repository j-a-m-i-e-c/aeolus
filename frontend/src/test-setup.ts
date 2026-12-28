// frontend/src/test-setup.ts — global setup for Vitest (jsdom environment)
//
// Registers @testing-library/jest-dom matchers (toBeInTheDocument, etc.) and
// runs React Testing Library cleanup after every test so component trees don't
// leak between cases.

import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// jsdom lacks the modal API. Real focus containment and restoration are
// exercised in Chromium by the reader navigation test.
if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
}

afterEach(() => {
  cleanup();
});
