import type { DelegatedTaskIcon } from "@t3tools/contracts/orchestrationV2";
import {
  ArrowLeftRightIcon,
  BugIcon,
  CodeXmlIcon,
  CpuIcon,
  DatabaseIcon,
  FileSearchIcon,
  FileTextIcon,
  GitBranchIcon,
  PaletteIcon,
  RocketIcon,
  SearchIcon,
  ShieldCheckIcon,
  TestTubeDiagonalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";

const icons = {
  search: SearchIcon,
  bug: BugIcon,
  code: CodeXmlIcon,
  wrench: WrenchIcon,
  review: FileSearchIcon,
  test: TestTubeDiagonalIcon,
  doc: FileTextIcon,
  git: GitBranchIcon,
  cpu: CpuIcon,
  palette: PaletteIcon,
  database: DatabaseIcon,
  rocket: RocketIcon,
  transfer: ArrowLeftRightIcon,
  shield: ShieldCheckIcon,
} satisfies Record<DelegatedTaskIcon, LucideIcon>;

export function WorkerIcon({ icon }: { icon: DelegatedTaskIcon }) {
  const Icon = icons[icon];
  return (
    <Icon aria-hidden data-worker-icon={icon} className="size-4 shrink-0 text-muted-foreground" />
  );
}
