export type UploadDecision =
  | "upload"
  | "skip-no-upload"
  | "skip-limit-exceeded"
  | "skip-no-bucket";

export interface UploadDecisionInput {
  /** `false` when the user passed --no-upload. */
  upload: boolean;
  bucket?: string;
  /** `true` if the package exceeds --max-mb. */
  limitExceeded: boolean;
}

/**
 * Decides whether the package should be uploaded. The --max-mb limit is
 * checked before any S3 work: if it is exceeded, nothing is uploaded.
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
