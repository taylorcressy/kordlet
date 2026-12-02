# Trust every poster; gate only approval

Kordlet serves only on loopback, and every caller is the owner or an agent the owner runs. Role checks and claim fences blocked routine tracker work: an agent could file an issue but not link its dependencies, and a reviewer could not correct a ticket it had just written without first claiming it. The owner then had to repeat each action through the CLI.

Every authenticated poster may now call every operation except approval. Callers self-identify through their credential or `Kordlet-Agent-Session`, and events still attribute each change to its actor.

- **Open to every poster:** project creation and updates, issue transitions and archiving, dependency add, remove and development verification, claim reassignment, credential management, export and import.
- **Edits need no claim:** `issue.update` and `comment.add` succeed without the active claim. The expected revision still rejects concurrent edits. A caller that supplies a claim generation is still checked against it, so an explicit concurrency condition is never discarded.
- **Claim operations:** any poster holding the current generation may release or reassign a claim. A crashed agent's claim no longer needs the owner.
- **Approval stays gated:** `issue.complete` requires the owner or a reviewer credential. `review.decide` lets agents request changes but approve only as the owner or a reviewer, and a submitter still cannot decide their own submission. *Amended by [ADR 0004](0004-owner-acknowledged-agent-approval.md): an agent may also approve or complete when it records the owner's instruction.*
- **Unchanged:** project-scoped credentials stay within their project, and permanent project deletion remains an owner browser action.

Consequence: a misbehaving agent can rearrange or archive work. Recovery is through the event log and backups, not prevention.
