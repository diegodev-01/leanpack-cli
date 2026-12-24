export const MB = 1024 * 1024;

export class MaxSizeExceededError extends Error {
  readonly sizeBytes: number;
  readonly maxMb: number;

  constructor(sizeBytes: number, maxMb: number) {
    super(
      `El paquete (${(sizeBytes / MB).toFixed(2)} MB) excede el límite --max-mb de ${maxMb} MB.`,
    );
    this.name = "MaxSizeExceededError";
    this.sizeBytes = sizeBytes;
    this.maxMb = maxMb;
  }
}

/**
 * Lanza MaxSizeExceededError si el tamaño supera estrictamente el límite.
 * No hace nada cuando no hay límite definido.
 */
export function assertWithinMaxMb(
  sizeBytes: number,
  maxMb: number | undefined,
): void {
  if (maxMb !== undefined && sizeBytes / MB > maxMb) {
    throw new MaxSizeExceededError(sizeBytes, maxMb);
  }
}
