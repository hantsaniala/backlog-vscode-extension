---
id: "DEMO-BUG-001"
type: "bug"
status: "in-progress"
priority: "critical"
severity: "blocker"
assignee: "carol"
reporter: "support"
labels: ["safari", "payments"]
components: ["web"]
story_points: 2
epic: null
sprint: "DEMO-SPRINT-002"
fix_version: null
resolution: null
parent: null
children: []
depends_on: []
blocks: ["DEMO-TASK-002"]
related_to: []
due_date: "2026-11-28"
created: "2026-11-26"
updated: "2026-11-29"
---
## Summary
Payment page blank on Safari
## Description
On Safari 18 the payment step renders an empty page: the card iframe throws before mounting.
**Blocks guest checkout** for every Safari user.

Steps to reproduce:
1. Open the cart in Safari 18
2. Click *Checkout*
3. The payment step stays blank
## Acceptance Criteria
- [ ] Payment step renders on Safari 18
- [ ] Regression test in the browser matrix
