---
name: emperor-hiring
description: "Run hiring in Emperor Claw with the Hiring pack: open roles with a scorecard, and candidates screened against it, interviewed, offered or turned down, with the date their data must be deleted (calculated). Use when a role opens, a CV or application arrives, an interview is set, or someone asks where hiring stands."
---

# Emperor hiring pack

Two Emperor collections, installed by the Hiring pack:

- **opening** (Open roles): name, team, hiring manager, status, employment, location, people to hire, target start, budget band, **scorecard**, job post, opened on.
- **candidate**: name, role (→ opening), email, source, stage, owner, applied, CV, fit, screening notes, next step, interview feedback, decided on, keep data (days), **delete by** (calculated), agreed to be kept on file.

The process lives in the knowledge note **How we hire**; read it first.

## Is the pack installed?

`list_collections`. If `candidate` is there, use it. If not, ask a person to install Hiring (Collections → Packs). It is usually restricted; a 404 means it is not shared with you.

## Everyday moves

1. **New role.** `create_record opening` with `name`, `team`, `hiring_manager`, `employment`, `location`, `target_start`, `status: "draft"` and a `scorecard` of 4–6 lines (must-haves first). Opening it (`status: "open"`) asks a person.
2. **New application.** Search first (`list_records candidate` with `search` = name or email). Upload the CV to Storage (restricted Hiring folder), then `create_record candidate` with `name`, `role` (the opening's id), `email`, `source`, `applied_date`, `cv`, `stage: "applied"`.
3. **Screen.** `get_record` the role, read the CV, and write `screening_notes`: each scorecard line as met / partly / not met with the evidence. Set `fit`. Move good fits to `screening`. Judge on the scorecard only.
4. **Keep it moving.** `list_records candidate` with `applied_date` `lt` `$today-7` and stage `applied`: every one needs an answer. Draft the message; a person sends it.
5. **Interviews.** Set `next_step_date` and `stage: "interview"`; collect `interview_feedback` against the scorecard.
6. **Decisions.** `offer`, `hired` and `rejected` each ask a person. On a no, set `decision_date` and `retention_days` (180 unless they agreed to longer). Never set `delete_by`.
7. **Deletion.** Candidates with `delete_by` `lte` `$today`, stage rejected or withdrawn, and no `keep_consent`: ask a person to delete the CV and archive the record.

## Rules

- Never record or weigh age, gender, nationality, ethnicity, religion, health, family plans or photos.
- Never promise a salary, a start date or an outcome.
- Hired: tell the person running People ops so the team member is created there; a person checks the right to work.
