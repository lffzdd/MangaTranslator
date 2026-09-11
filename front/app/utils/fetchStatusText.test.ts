import { describe, expect, it } from "vitest";

import { fetchStatusText } from "./fetchStatusText";

describe("fetchStatusText", () => {
  it("renders a percentage for model downloads", () => {
    expect(
      fetchStatusText("model_download", "model_download|OCR|model.bin|50|100", null, null),
    ).toContain("50%");
  });

  it("includes an error message", () => {
    expect(fetchStatusText("error", null, null, "network unavailable")).toContain(
      "network unavailable",
    );
  });
});
