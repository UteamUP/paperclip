import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SUPPORTED_UTEAMUP_PREFERRED_MODELS = [
  { provider: "openai", model: "gpt-6.2-sol" },
  { provider: "anthropic", model: "claude-sonnet-4-6" },
] as const;

export type SupportedUteamupPreferredModel = (typeof SUPPORTED_UTEAMUP_PREFERRED_MODELS)[number];

export type UteamupPreferredModelResolution =
  | { kind: "none" }
  | { kind: "clear" }
  | { kind: "selected"; provider: SupportedUteamupPreferredModel["provider"]; model: SupportedUteamupPreferredModel["model"] }
  | { kind: "invalid"; reason: string }
  | { kind: "read_error"; reason: string };

export type UteamupReportFetcher = (guid: string) => Promise<Record<string, unknown>>;

const UTEAMUP_GUID_REGEX = /\buteamup-guid:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export function extractUteamupGuidFromDescription(description: string | null | undefined): string | null {
  if (typeof description !== "string" || description.length === 0) return null;
  const match = UTEAMUP_GUID_REGEX.exec(description);
  return match ? match[1].toLowerCase() : null;
}

export function validatePreferredModelContract(report: Record<string, unknown>): UteamupPreferredModelResolution {
  if (!Object.prototype.hasOwnProperty.call(report, "preferredModel")) {
    return { kind: "none" };
  }
  const raw = report.preferredModel;
  if (raw === null) {
    return { kind: "clear" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "invalid", reason: "preferredModel must be an object with provider and model, or null" };
  }
  const record = raw as Record<string, unknown>;
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (!provider || !model) {
    return { kind: "invalid", reason: "preferredModel requires non-empty provider and model" };
  }
  const matched = SUPPORTED_UTEAMUP_PREFERRED_MODELS.find(
    (entry) => entry.provider === provider && entry.model === model,
  );
  if (!matched) {
    return {
      kind: "invalid",
      reason: `Unsupported preferredModel selection: ${provider}/${model}`,
    };
  }
  return { kind: "selected", provider: matched.provider, model: matched.model };
}

export type PreferredModelFailureCode =
  | "unsupported_preferred_model"
  | "preferred_model_unavailable";

export class PreferredModelFailure extends Error {
  readonly code: PreferredModelFailureCode;

  constructor(code: PreferredModelFailureCode, message: string) {
    super(message);
    this.name = "PreferredModelFailure";
    this.code = code;
  }
}

async function defaultUteamupReportFetcher(guid: string): Promise<Record<string, unknown>> {
  const cliPath = process.env.PAPERCLIP_UTEAMUP_CLI_PATH?.trim() || "uteamup-agent";
  const profile = process.env.PAPERCLIP_UTEAMUP_CLI_PROFILE?.trim();
  const args = profile
    ? ["-P", profile, "bugsandfeatures", "get", guid, "-o", "json"]
    : ["bugsandfeatures", "get", guid, "-o", "json"];
  const { stdout } = await execFileAsync(cliPath, args, {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  const parsed = JSON.parse(stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Unexpected response shape from uteamup-agent");
  }
  return parsed as Record<string, unknown>;
}

export async function resolveUteamupPreferredModel(
  guid: string,
  fetcher: UteamupReportFetcher = defaultUteamupReportFetcher,
): Promise<UteamupPreferredModelResolution> {
  try {
    const report = await fetcher(guid);
    return validatePreferredModelContract(report);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "read_error", reason: message };
  }
}
