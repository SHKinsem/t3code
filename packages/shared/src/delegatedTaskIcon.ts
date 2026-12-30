import type { DelegatedTaskIcon } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpTaskRole } from "@t3tools/contracts/orchestrationV2";

const roleIcons = {
  research: "search",
  implementation: "code",
  review: "review",
  test: "test",
  design: "palette",
  general: "doc",
} satisfies Record<OrchestratorMcpTaskRole, DelegatedTaskIcon>;

export function delegatedTaskIcon(
  task?: {
    readonly role?: OrchestratorMcpTaskRole | undefined;
    readonly icon?: DelegatedTaskIcon | undefined;
  } | null,
): DelegatedTaskIcon {
  return task?.icon ?? roleIcons[task?.role ?? "general"];
}
