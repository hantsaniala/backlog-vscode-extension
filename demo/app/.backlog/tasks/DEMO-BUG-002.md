---
id: "DEMO-BUG-002"
type: "bug"
status: "todo"
priority: "high"
severity: "critical"
assignee: null
reporter: "support"
labels: ["payments"]
components: ["web", "api"]
story_points: 3
epic: "DEMO-EPIC-001"
sprint: null
fix_version: null
resolution: null
parent: null
children: []
depends_on: []
blocks: []
related_to: []
due_date: null
created: "2026-11-27"
updated: "2026-11-27"
---
## Summary
Orders charged twice on double click
## Description
Clicking *Pay* twice quickly creates two charges. The button must disable after the first click and the API must be idempotent.
