# Agents approve on a recorded owner acknowledgement

ADR 0003 kept approval for the owner and reviewer credentials. In practice the owner directs agents in conversation ("approve the in-review tickets") and then had to repeat every approval by hand in the browser or CLI.

An agent credential may now approve a review (`review.decide` with `approve`) or complete an issue (`issue.complete`) when it passes `ownerAcknowledgement`: a non-blank quote or summary of the owner's explicit instruction, up to 1,000 characters.

- **Recorded:** the acknowledgement is stored on the decided review and on the audit event, next to the agent's actor ID. The web review panel shows it.
- **Unchanged:** owners and reviewer credentials approve without it. A submitter still cannot decide their own submission. Pending-revision, blocker and criteria checks still apply. Agents without an acknowledgement can still only request changes.
- **Trust model:** like ADR 0003, this relies on loopback-only service and agents the owner runs. Kordlet cannot verify that the owner really said it; the record makes a false claim visible and attributable, and the event log supports reversal.
