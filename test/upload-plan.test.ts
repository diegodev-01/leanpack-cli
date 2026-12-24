import { describe, expect, it } from "vitest";

import { decideUpload } from "../src/modules/s3-uploader/upload-plan.js";

describe("decideUpload", () => {
  it("sube cuando se pidió subir y no se excede el límite", () => {
    expect(
      decideUpload({ upload: true, bucket: "b", limitExceeded: false }),
    ).toBe("upload");
  });

  it("no sube cuando se excede --max-mb", () => {
    expect(
      decideUpload({ upload: true, bucket: "b", limitExceeded: true }),
    ).toBe("skip-limit-exceeded");
  });

  it("respeta --no-upload aunque se exceda el límite", () => {
    expect(
      decideUpload({ upload: false, bucket: "b", limitExceeded: true }),
    ).toBe("skip-no-upload");
  });

  it("no sube sin bucket", () => {
    expect(decideUpload({ upload: true, limitExceeded: false })).toBe(
      "skip-no-bucket",
    );
  });
});
