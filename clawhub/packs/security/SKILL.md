---
name: emperor-security
description: "Keep security evidence in Emperor Claw with the Security & trust pack: incidents with severity, timeline and a reviewed postmortem, quarterly access reviews signed off by a person, the risk register and policies with review dates. Use when something breaks or leaks, access reviews are due, a customer sends a security questionnaire, or a policy needs review."
---

# Emperor security & trust pack

Four Emperor collections, installed by the Security & trust pack:

- **incident** (Security incidents): incident, severity (sev1-sev4), detected, kind, systems, customers affected, personal data involved, status, timeline, root cause, follow-up actions, postmortem, resolved on, incident lead.
- **access_review** (Access reviews): review, system, reviewer, due, status, accounts checked / removed / rights reduced, findings, evidence, signed off on.
- **risk** (Risks): risk, category, likelihood, impact, treatment, controls, status, owner, review dates.
- **policy** (Policies): policy, version, document, owner, status, approved on, review every, next review (calculated), applies to, acknowledged by.

The process lives in the knowledge note **How we keep security evidence**; read it first.

## Is the pack installed?

`list_collections`. If `incident` is there, use it. If not, ask a person to install Security & trust (Collections → Packs).

## Everyday moves

1. **Incident**: `create_record incident` as soon as it is noticed, with severity, `detected_date`, kind and lead. Append timestamped lines to `timeline` as things happen. Never paste the leaked secret or password into the record. Personal data involved: set `personal_data`, record a breach in Privacy if installed, and tell the privacy owner at once.
2. **Postmortem**: for sev1 and sev2, draft the postmortem (root cause, actions with owners) in Storage, create a task per action, then move to `closed`; it asks a person.
3. **Access reviews**: at the start of each quarter, `create_record access_review` per important system with a reviewer and due date. Collect the user list (`evidence`), compare with the people list, list leavers and excess rights in `findings`. The reviewer signs off (`signed_off` asks a person). You never remove access yourself.
4. **Risks**: add risks from incidents, reviews and new vendors. Accepting one (`accepted`) asks a person.
5. **Questionnaires**: answer from approved policies, signed-off reviews and closed incidents; quote what the records say, and list what is missing or overdue rather than claiming it.

## Rules

- Evidence is what the records show; never back-date a review or a sign-off.
