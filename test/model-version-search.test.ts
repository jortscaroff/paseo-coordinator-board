import { expect, test } from "bun:test";
import { modelChoices } from "../client/model-choices";

test("a dotted model version matches the provider's hyphenated ID even without a friendly label", () => {
  const data = {
    providers: [{ id: "claude", label: "Claude Code", available: true, included: true, status: "ready" as const, modelCount: 2 }],
    catalog: ["claude-sonnet-5-5", "claude-sonnet-5-6"].map(model => ({
      provider: "claude", model, label: model, efforts: [], isDefault: false,
    })),
    routing: {},
  };
  for (const query of ["Sonnet 5.6", "claude-sonnet-5-6", "sonnet-5.6"]) {
    const matches = modelChoices(data, "C", query);
    expect(matches.count).toBe(1);
    expect(matches.groups[0].rows[0].model).toBe("claude-sonnet-5-6");
  }
});
