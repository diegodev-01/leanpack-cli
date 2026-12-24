export type UploadDecision =
  | "upload"
  | "skip-no-upload"
  | "skip-limit-exceeded"
  | "skip-no-bucket";

export interface UploadDecisionInput {
  /** `false` cuando el usuario pasó --no-upload. */
  upload: boolean;
  bucket?: string;
  /** `true` si el paquete excede --max-mb. */
  limitExceeded: boolean;
}

/**
 * Decide si se debe subir el paquete. El límite --max-mb se evalúa antes de
 * cualquier trabajo con S3: si se excede, nunca se sube.
 */
export function decideUpload({
  upload,
  bucket,
  limitExceeded,
}: UploadDecisionInput): UploadDecision {
  if (!upload) return "skip-no-upload";
  if (!bucket) return "skip-no-bucket";
  if (limitExceeded) return "skip-limit-exceeded";
  return "upload";
}
