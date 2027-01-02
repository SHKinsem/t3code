import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";
import {
  extractCoordinatorDisplayName,
  formatRenamedCoordinatorTitle,
} from "./coordinatorHub.logic";

export interface RenameCoordinatorTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
}

function RenameCoordinatorForm(props: {
  readonly target: RenameCoordinatorTarget;
  readonly onSaveStart: () => () => void;
}) {
  const { target, onSaveStart } = props;
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const initialDisplayName = extractCoordinatorDisplayName(target.title);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const displayName = draft ?? initialDisplayName;
  const formattedTitle = formatRenamedCoordinatorTitle(displayName);
  const canSave =
    !saving && canOperate && formattedTitle !== null && formattedTitle !== target.title.trim();

  const save = async () => {
    if (!canSave || formattedTitle === null) return;
    const onDone = onSaveStart();
    setSaving(true);
    const result = await updateThreadMetadata({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, title: formattedTitle },
    });
    setSaving(false);
    if (result._tag === "Success") {
      onDone();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to rename Coordinator`,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      });
    }
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Rename Coordinator</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Edit the display name only. The <code>[Coordinator]</code> prefix is preserved on save
            so the read-only lock stays active.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-1.5">
          <Label htmlFor="coordinator-display-name">
            <T>Display name</T>
          </Label>
          <Input
            id="coordinator-display-name"
            value={displayName}
            onChange={(event) =>
              setDraft(event.target.value === initialDisplayName ? null : event.target.value)
            }
            placeholder={gt`Coordinator name`}
            disabled={saving || !canOperate}
            autoFocus
          />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function RenameCoordinatorDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: RenameCoordinatorTarget | null;
}) {
  const openingRef = useRef(0);
  const handleOpenChange = (nextOpen: boolean) => {
    openingRef.current += 1;
    props.onOpenChange(nextOpen);
  };

  return (
    <Dialog open={props.open && props.target !== null} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-md">
        {props.target !== null ? (
          <RenameCoordinatorForm
            key={`${props.target.environmentId}:${props.target.threadId}`}
            target={props.target}
            onSaveStart={() => {
              const opening = openingRef.current;
              return () => {
                if (openingRef.current === opening) handleOpenChange(false);
              };
            }}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
