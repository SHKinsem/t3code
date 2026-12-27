import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

export const COORDINATOR_PROFILE_IDS = ["economy", "balanced", "turbo"] as const;
export type CoordinatorBuiltinId = (typeof COORDINATOR_PROFILE_IDS)[number];
export const DEFAULT_COORDINATOR_PROMPTS = {
  economy:
    "优先复用已有结论和热会话。能由一个线程完成的工作就集中派单，常规任务用较低思考档位，遇到高风险或验证失败再升级。保留必要的验证。",
  balanced:
    "按任务难度和风险选择模型与思考档位。独立且能明显缩短等待的任务可并行派发，有依赖的任务按顺序完成，复用已有上下文并验证关键结果。",
  turbo:
    "在可用额度和并发限制内优先缩短交付时间。将相互独立的任务并行派发，复杂推理使用更强模型和更高思考档位，对关键结果安排独立复核。",
} as const;
export const COORDINATOR_PROFILE_NAME_LIMIT = 12;
export const COORDINATOR_PROMPT_LIMIT = 8000;

const Prompt = Schema.String.check(
  Schema.isMaxLength(COORDINATOR_PROMPT_LIMIT),
  Schema.makeFilter(
    (value) => value.trim() !== "" && !value.includes("\0") && !/\p{Cs}/u.test(value),
  ),
);
const CustomProfile = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^custom-[a-z0-9-]{1,64}$/)),
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(COORDINATOR_PROFILE_NAME_LIMIT),
    Schema.makeFilter((name) => !/[\p{Cc}\p{Cs}]/u.test(name)),
  ),
  prompt: Prompt,
});

export function coordinatorProfileNameKey(name: string) {
  return name.trim().normalize("NFKC").toLowerCase();
}

// A custom name must remain unambiguous when another client changes the UI language.
const reservedNames = new Set([
  "省额度",
  "均衡",
  "狂烧额度",
  "economy",
  "balanced",
  "turbo",
  "sparsam",
  "ausgewogen",
  "ahorro",
  "equilibrado",
  "économie",
  "équilibré",
  "節約",
  "バランス",
  "ターボ",
  "절약",
  "균형",
  "터보",
  "oszczędny",
  "zrównoważony",
  "econômico",
  "экономный",
  "сбалансированный",
  "турбо",
  "sparläge",
  "balanserad",
]);

export function isReservedCoordinatorProfileName(name: string) {
  return reservedNames.has(coordinatorProfileNameKey(name));
}

export const CoordinatorProfiles = Schema.Struct({
  revision: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  overrides: Schema.Struct({
    economy: Schema.optionalKey(Prompt),
    balanced: Schema.optionalKey(Prompt),
    turbo: Schema.optionalKey(Prompt),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  custom: Schema.Array(CustomProfile)
    .check(
      Schema.makeFilter((custom) => {
        const names = new Set<string>();
        const ids = new Set<string>();
        for (const profile of custom) {
          const key = coordinatorProfileNameKey(profile.name);
          if (reservedNames.has(key) || names.has(key) || ids.has(profile.id)) return false;
          names.add(key);
          ids.add(profile.id);
        }
        return true;
      }),
    )
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type CoordinatorProfiles = typeof CoordinatorProfiles.Type;
export const DEFAULT_COORDINATOR_PROFILES = Schema.decodeSync(CoordinatorProfiles)({});

export const SelectCoordinatorProfile = Schema.Struct({
  projectId: ProjectId,
  id: TrimmedNonEmptyString,
  previousId: TrimmedNonEmptyString,
});

type ProfileSettings = Pick<
  ServerSettings,
  "coordinatorProfiles" | "coordinatorProfileId" | "projectSettingsOverrides"
>;

export function coordinatorProfileId(library: CoordinatorProfiles, id: string) {
  return Object.hasOwn(DEFAULT_COORDINATOR_PROMPTS, id) ||
    library.custom.some((profile) => profile.id === id)
    ? id
    : "balanced";
}

export function resolveCoordinatorProfile(settings: ProfileSettings, projectId?: ProjectId | null) {
  const library = settings.coordinatorProfiles;
  const id =
    (projectId && Object.hasOwn(settings.projectSettingsOverrides, projectId)
      ? settings.projectSettingsOverrides[projectId]?.coordinatorProfileId
      : undefined) ?? settings.coordinatorProfileId;
  const builtin = COORDINATOR_PROFILE_IDS.find((key) => key === id);
  if (!builtin) {
    const profile = library.custom.find((item) => item.id === id);
    if (profile) return profile;
  }
  const key = builtin ?? "balanced";
  return { id: key, prompt: library.overrides[key] ?? DEFAULT_COORDINATOR_PROMPTS[key] };
}
