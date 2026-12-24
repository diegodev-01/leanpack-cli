import { describe, expect, it } from "vitest";

import {
  assertWithinMaxMb,
  MaxSizeExceededError,
  MB,
} from "../src/modules/validation/size-limit.js";

describe("assertWithinMaxMb", () => {
  it("no hace nada cuando no hay límite", () => {
    expect(() => assertWithinMaxMb(500 * MB, undefined)).not.toThrow();
  });

  it("acepta un tamaño exactamente igual al límite", () => {
    expect(() => assertWithinMaxMb(5 * MB, 5)).not.toThrow();
  });

  it("lanza MaxSizeExceededError con 1 byte por encima del límite", () => {
    expect(() => assertWithinMaxMb(5 * MB + 1, 5)).toThrow(
      MaxSizeExceededError,
    );
  });

  it("lanza MaxSizeExceededError cuando excede el límite", () => {
    const sizeBytes = 5 * MB + 1024 * 100;
    let caught: unknown;
    try {
      assertWithinMaxMb(sizeBytes, 5);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MaxSizeExceededError);
    const error = caught as MaxSizeExceededError;
    expect(error.name).toBe("MaxSizeExceededError");
    expect(error.sizeBytes).toBe(sizeBytes);
    expect(error.maxMb).toBe(5);
    expect(error.message).toBe(
      "The package (5.10 MB) exceeds the --max-mb limit of 5 MB.",
    );
  });
});
