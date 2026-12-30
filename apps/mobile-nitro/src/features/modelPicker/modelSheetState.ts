import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export const queryAtom = Atom.make("").pipe(Atom.keepAlive);
/** The providers whose older models "Show more" has revealed, until the sheet opens again. */
export const expandedLegacyAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);
export const railAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const managingProfilesAtom = Atom.make(false).pipe(Atom.keepAlive);

// Dismissing the native sheet leaves its React root mounted.
export function resetModelSheet(registry: AtomRegistry.AtomRegistry) {
  registry.set(queryAtom, "");
  registry.set(railAtom, null);
  registry.set(expandedLegacyAtom, new Set<string>());
  registry.set(managingProfilesAtom, false);
}
