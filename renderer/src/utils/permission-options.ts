// The permission card lists its options top to bottom, and keyboard focus,
// number keys and clicks all address them by position. "Yes, don't ask again"
// is only shown for some requests, so the positions of "No" and the custom
// reply shift with it. Every caller looks positions up here instead of
// hard-coding them; hard-coded positions once made Esc land on the empty
// custom reply, which does nothing, so the card stayed open.

export type PermissionAction = 'yes' | 'dontAskAgain' | 'no' | 'custom'

const WITH_DONT_ASK_AGAIN: readonly PermissionAction[] = ['yes', 'dontAskAgain', 'no', 'custom']
const WITHOUT_DONT_ASK_AGAIN: readonly PermissionAction[] = ['yes', 'no', 'custom']

export function permissionActions(showDontAskAgain: boolean): readonly PermissionAction[] {
  return showDontAskAgain ? WITH_DONT_ASK_AGAIN : WITHOUT_DONT_ASK_AGAIN
}

// Position of an action on the card, or -1 when the card does not show it
// ("dontAskAgain" without suggestions).
export function permissionIndexOf(showDontAskAgain: boolean, action: PermissionAction): number {
  return permissionActions(showDontAskAgain).indexOf(action)
}
