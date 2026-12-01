---
id: "DEMO-CHORE-001"
type: "chore"
status: "done"
priority: "low"
severity: null
assignee: "dave"
reporter: "dave"
labels: ["infra"]
components: ["web"]
story_points: 1
epic: null
sprint: "DEMO-SPRINT-001"
fix_version: "1.2.0"
resolution: "done"
parent: null
children: []
depends_on: []
blocks: []
related_to: []
due_date: null
created: "2026-11-02"
updated: "2026-11-06"
---
## Summary
Upgrade the web app to Node 22
## Description
Bump the runtime, CI image and `engines` field.
## Acceptance Criteria
- [x] CI green on Node 22
- [x] Production deployed on Node 22
