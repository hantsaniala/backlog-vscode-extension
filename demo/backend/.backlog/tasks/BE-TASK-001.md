---
id: "BE-TASK-001"
type: "task"
status: "in-progress"
priority: "high"
severity: null
assignee: "grace"
reporter: "alice"
labels: ["orders"]
components: ["api"]
story_points: 5
epic: null
sprint: null
fix_version: null
resolution: null
parent: null
children: []
depends_on: []
blocks: ["DEMO-TASK-002"]
related_to: []
due_date: null
created: "2026-11-02"
updated: "2026-11-27"
---
## Summary
Add the guest order endpoint
## Description
`POST /orders/guest` creating an order without a user. Needed by `DEMO-TASK-002` in the app project.
## Acceptance Criteria
- [x] Endpoint validates the payload
- [ ] Idempotency key supported
