# Approval expiry — default-include, with one deliberate exception

Status: implemented (2026-12-10). Applies to `expireStaleApprovals` in
`src/lib/approvals.ts` and `isExpirableApproval` in `src/lib/approval-status.ts`.

## The defect: two holes, not one

A pending approval is an agent waiting to act. Two independent paths let one wait
forever:

1. **The expiry predicate was an allow-list.** It expired a card when
   `actionType IN ('send_email','publish','spend','delete')` **or**
   `metadata->>'kind' = 'action_policy'`. `requestApprovalForTasks` writes
   `actionType` but no `metadata.kind` (`approvals.ts:705`), so a card raised
   through `request_approval` with a type outside those four — `deploy`, `release`,
   any key added later — never expired. Live proof: approval `4cbdac7d`
   (`deploy`, Stayolo) sat pending for 35 days at `escalationLevel 0`.
2. **Escalation skips the fallback tier.** `escalateStaleApprovals` filters
   `ne(approvals.approverKind, "admins")` (`approvals.ts:351`), so a card that
   fell through to owners/admins — the routing result whenever no agent approver
   is allowed the action — has no timer at all. For that tier, expiry is the only
   self-propelled exit. "Expire *or* escalate" was never a choice.

## The rule

**Expire unless the ask is a task closure.** `TASK_CLOSURE_ACTION_TYPES`
(`approval-status.ts`) lists exactly `["task_done"]`; the SQL sweep uses
`notInArray(...TASK_CLOSURE_ACTION_TYPES)` and the pure predicate uses
`!isTaskClosureAsk(...)`, both derived from that one list, so the two cannot drift.

Why invert instead of extending the list: an allow-list makes a type that nobody
remembers to add *immortal*, and the failure is silent — the card simply sits
there. Default-include makes the failure loud (a closure ask that expires) and
bounded (fix it by adding one entry), and it means the owners/admins fallback
tier needs no special case: routing never enters the expiry predicate.

Why `task_done` is exempt, deliberately: it is a sign-off on live work, not an
intent to act. Expiring it would discard a decision the human never refused, and
the requester would have to raise the same card again. A closure card may wait as
long as it needs to. This is the only immortal class, and it is immortal by
design, not by omission.

## What happens to the cards pending when this ships

Queue at 2026-12-10T10:40Z (7 cards, every one on the `admins` fallback):

| Card | Type | Requested | Outcome |
| --- | --- | --- | --- |
| `4cbdac7d` | `deploy` (Stayolo) | 2026-11-05 | **expires on the next sweep** — the one retroactive effect |
| `e4b035b9` | `task_done` | 2026-11-22 | stays pending (documented exception) |
| `36ff02b1` | `send_email` (kind `action_policy`) | 2026-12-09T03:13Z | expires 2026-12-11T03:13Z on the existing rule |
| `385c29b0` | `spend` | 2026-12-09T04:14Z | expires 2026-12-11T04:14Z |
| `6504ed54` | `publish` | 2026-12-09T15:12Z | expires 2026-12-11T15:12Z |
| `a686663c` | `publish` | 2026-12-09T15:16Z | expires 2026-12-11T15:16Z |
| `dfbffba1` | `post_social` (kind `action_policy`) | 2026-12-10T10:38Z | expires 2026-12-12T10:38Z |

Expiry means **do not act**: `resolutionTaskState` leaves the task untouched and
the requester is told in plain words to ask again if the action is still needed.
Nothing is approved by an expiry, so the retroactive case cannot deploy an old
tree — and `4cbdac7d` re-raised later carries a current one.

## Tests

- `tests/unit/approval-status.test.ts` — every listed and unlisted action type
  expires (including `deploy` and an empty type), `task_done` does not, and the
  exclusion set is asserted to be exactly `["task_done"]`.
- `tests/integration/watchdog-routines-approvals.test.ts` — an aged `deploy` ask
  and an unlisted key, both raised through `request_approval` (no
  `metadata.kind`), expire on a real database, on a tier that is not an agent
  step; the requester is told not to act; the `task_done` card stays pending.

No live approval card is created to prove any of this.
