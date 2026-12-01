---
id: "DEMO-TASK-003"
type: "task"
status: "review"
priority: "medium"
severity: null
assignee: "bob"
reporter: "alice"
labels: ["email"]
components: ["api"]
story_points: 3
epic: "DEMO-EPIC-001"
sprint: "DEMO-SPRINT-002"
fix_version: null
resolution: null
parent: "DEMO-STORY-001"
children: []
depends_on: []
blocks: []
related_to: ["DEMO-BUG-003"]
due_date: null
created: "2026-11-20"
updated: "2026-11-30"
---
## Summary
Send order receipts to guest emails
## Description
Reuse the receipt template; guests get the same email as members, minus the account link.
## Acceptance Criteria
- [x] Receipt sent within one minute
- [x] No account link for guests
