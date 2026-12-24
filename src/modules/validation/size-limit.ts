export const MB = 1024 * 1024;

export class MaxSizeExceededError extends Error {
  readonly sizeBytes: number;
  readonly maxMb: number;

  constructor(sizeBytes: number, maxMb: number) {
    super(
      `The package (${(sizeBytes / MB).toFixed(2)} MB) exceeds the --max-mb limit of ${maxMb} MB.`,
    );
    this.name = "MaxSizeExceededError";
    this.sizeBytes = sizeBytes;
    this.maxMb = maxMb;
  }
}

/**
 * Throws MaxSizeExceededError if the size is strictly greater than the limit.
 * Does nothing when no limit is set.
 */
export function assertWithinMaxMb(
  sizeBytes: number,
  maxMb: number | undefined,
): void {
  if (maxMb !== undefined && sizeBytes / MB > maxMb) {
    throw new MaxSizeExceededError(sizeBytes, maxMb);
  }
}
