import { describe, expect, it } from "vitest";
import {
  extractUteamupGuidFromDescription,
  resolveUteamupPreferredModel,
  validatePreferredModelContract,
} from "../services/uteamup-preferred-model.js";

describe("uteamup-preferred-model", () => {
  describe("extractUteamupGuidFromDescription", () => {
    it("extracts canonical uteamup-guid from issue description", () => {
      const desc = "Source metadata\nuteamup-guid: DD37BF5C-62EF-44FE-8FBB-DB1CCFB145BE\nMore text";
      expect(extractUteamupGuidFromDescription(desc)).toBe("dd37bf5c-62ef-44fe-8fbb-db1ccfb145be");
    });

    it("returns null when uteamup-guid is absent or description is empty", () => {
      expect(extractUteamupGuidFromDescription(null)).toBeNull();
      expect(extractUteamupGuidFromDescription("")).toBeNull();
      expect(extractUteamupGuidFromDescription("No guid here")).toBeNull();
    });
  });

  describe("validatePreferredModelContract", () => {
    it("returns none when preferredModel key is absent (older backend)", () => {
      expect(validatePreferredModelContract({ externalGuid: "dd37bf5c-62ef-44fe-8fbb-db1ccfb145be" })).toEqual({
        kind: "none",
      });
    });

    it("returns clear when preferredModel is explicitly null", () => {
      expect(validatePreferredModelContract({ preferredModel: null })).toEqual({
        kind: "clear",
      });
    });

    it("accepts exact supported pairs openai/gpt-6.2-sol and anthropic/claude-sonnet-4-6", () => {
      expect(
        validatePreferredModelContract({ preferredModel: { provider: "openai", model: "gpt-6.2-sol" } }),
      ).toEqual({
        kind: "selected",
        provider: "openai",
        model: "gpt-6.2-sol",
      });
      expect(
        validatePreferredModelContract({ preferredModel: { provider: "anthropic", model: "claude-sonnet-4-6" } }),
      ).toEqual({
        kind: "selected",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      });
    });

    it("rejects malformed preferredModel selections and accepts any non-empty provider/model pair", () => {
      expect(
        validatePreferredModelContract({ preferredModel: { provider: "openai", model: "gpt-4o" } }),
      ).toEqual({
        kind: "selected",
        provider: "openai",
        model: "gpt-4o",
      });
      expect(validatePreferredModelContract({ preferredModel: "openai/gpt-6.2-sol" }).kind).toBe("invalid");
      expect(validatePreferredModelContract({ preferredModel: [] }).kind).toBe("invalid");
      expect(validatePreferredModelContract({ preferredModel: { provider: "openai", model: "" } }).kind).toBe("invalid");
    });
  });

  describe("resolveUteamupPreferredModel", () => {
    it("returns read_error when fetcher throws without acting as clear", async () => {
      const result = await resolveUteamupPreferredModel("dd37bf5c-62ef-44fe-8fbb-db1ccfb145be", async () => {
        throw new Error("network timeout");
      });
      expect(result).toEqual({ kind: "read_error", reason: "network timeout" });
    });

    it("returns selected when fetcher returns supported preferredModel", async () => {
      const result = await resolveUteamupPreferredModel("dd37bf5c-62ef-44fe-8fbb-db1ccfb145be", async () => ({
        preferredModel: { provider: "anthropic", model: "claude-sonnet-4-6" },
      }));
      expect(result).toEqual({
        kind: "selected",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      });
    });
  });
});
