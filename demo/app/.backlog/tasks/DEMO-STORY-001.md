---
id: "DEMO-STORY-001"
type: "story"
status: "todo"
priority: "high"
severity: null
assignee: "alice"
reporter: "product"
labels: ["checkout", "growth"]
components: ["web", "api"]
story_points: 8
epic: "DEMO-EPIC-001"
sprint: "DEMO-SPRINT-002"
fix_version: null
resolution: null
parent: null
children: ["DEMO-TASK-002", "DEMO-TASK-003"]
depends_on: []
blocks: []
related_to: []
due_date: "2026-12-12"
created: "2026-11-02"
updated: "2026-11-25"
---
## Summary
Customers can sign up and check out as a guest
## Description
Let first-time visitors buy **without creating an account**, then offer sign-up on the confirmation page.

### Flow
1. Cart → *Checkout as guest*
2. Shipping and payment
3. Confirmation page with a one-click "Save my details" sign-up

### Fields kept for the optional account

| Field   | Required | Notes                     |
|---------|----------|---------------------------|
| Email   | yes      | used for the receipt      |
| Address | yes      | reused on next order      |
| Phone   | no       | only for delivery updates |

```ts
// Guest orders are linked once the visitor signs up.
await orders.linkGuestOrders(email, newUserId);
```

### Rollout checklist
- [x] Feature flag created
- [x] ~~Account wall on checkout~~ removed
- [ ] Enable for 10% of visitors
- [ ] Enable for everyone

See the [checkout spec](https://example.com/checkout-spec), https://example.com/survey-results and `DEMO-TASK-002`.
> Guest checkout is the top request in the last customer survey.
## Acceptance Criteria
- [x] Guest checkout reachable from the cart
- [x] Receipt emailed to guests
- [ ] Sign-up offered on the confirmation page
- [ ] Guest orders linked after sign-up
