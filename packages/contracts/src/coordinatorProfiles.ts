import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

export const COORDINATOR_PROFILE_IDS = ["auto", "economy", "balanced", "turbo"] as const;
export type CoordinatorBuiltinId = (typeof COORDINATOR_PROFILE_IDS)[number];
export const DEFAULT_COORDINATOR_PROFILE_ID: CoordinatorBuiltinId = "auto";
const followUpGuidance =
  "续发默认省略 model 和 options，保留热缓存。仅当原上下文不可或缺、任务范围或难度显著变化且不便另开线程时才原地切换。收到高上下文或冷缓存 contextSignal 预警时，优先保持原配置收尾，或通过 freshContext: true / 新 delegate_task 摘要交接。";
export const DEFAULT_COORDINATOR_PROMPTS = {
  auto:
    "默认遵循尾部 quota_pacing 块注入的各 Provider 实时配速档位差异化派单（未计量 Provider 按均衡处理）：盈余充裕（turbo）的 Provider 在当前任务内积极并行、优先高档模型并追加独立复核，范围外积压先简短提议绝不越权；收紧或告急（tight/critical）的 Provider 控制并发、常规活下探轻量档或改派其他充裕 Provider。" +
    followUpGuidance,
  economy:
    "首次派单按风险选择模型和思考档位，常规任务用低档。优先复用已有结论，集中派单并保留必要验证。" +
    followUpGuidance,
  balanced:
    "首次派单按难度和风险选择模型和思考档位。独立且能明显缩短等待的任务可并行派发，有依赖的任务按顺序完成，验证关键结果。" +
    followUpGuidance,
  turbo:
    "首次派单时为复杂推理选择更强模型和更高思考档位。在额度和并发限制内并行派发独立任务，对关键结果安排独立复核。仅在当前任务范围内积极提效；若发现范围外积压或技术债，先向用户简短提议，获确认后再派单，绝不越权。" +
    followUpGuidance,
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
  "智能配速",
  "自动配速",
  "auto",
  "auto pace",
  "auto-tempo",
  "ritmo automático",
  "rythme auto",
  "自動ペース",
  "자동 페이스",
  "auto tempo",
  "авто-темп",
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
    auto: Schema.optionalKey(Prompt),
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
    : DEFAULT_COORDINATOR_PROFILE_ID;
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
  const key = builtin ?? DEFAULT_COORDINATOR_PROFILE_ID;
  return { id: key, prompt: library.overrides[key] ?? DEFAULT_COORDINATOR_PROMPTS[key] };
}
