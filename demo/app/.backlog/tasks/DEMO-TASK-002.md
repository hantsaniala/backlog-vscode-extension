---
id: "DEMO-TASK-002"
type: "task"
status: "in-progress"
priority: "high"
severity: null
assignee: "alice"
reporter: "alice"
labels: ["checkout", "frontend"]
components: ["web"]
story_points: 5
epic: "DEMO-EPIC-001"
sprint: "DEMO-SPRINT-002"
fix_version: null
resolution: null
parent: "DEMO-STORY-001"
children: []
depends_on: ["BE-TASK-001"]
blocks: []
related_to: []
due_date: null
created: "2026-11-20"
updated: "2026-11-28"
---
## Summary
Build the guest checkout form
## Description
Single-page form for shipping and payment, with inline validation.
Needs the backend order endpoint (`BE-TASK-001`, cross-project dependency).
## Acceptance Criteria
- [x] Form validates on blur
- [ ] Submits to the new order endpoint
