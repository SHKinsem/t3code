import { T, Var } from "gt-react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

export function DeleteCoordinatorDialog(props: {
  readonly open: boolean;
  readonly title: string;
  readonly deleting: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!props.deleting) props.onOpenChange(nextOpen);
      }}
    >
      <AlertDialogPopup className="max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Delete Coordinator session?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              Delete “<Var>{props.title}</Var>”? Server <code>thread.delete</code> permanently
              deletes this Coordinator and its local child threads. To keep workers and hide this
              session reversibly, archive it instead.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose
            render={<Button type="button" variant="outline" disabled={props.deleting} />}
          >
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={props.deleting}
            onClick={props.onConfirm}
          >
            {props.deleting ? <Spinner size="xs" /> : null}
            <T>Delete Coordinator</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
