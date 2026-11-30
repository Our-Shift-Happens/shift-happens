# Shift Happens analytics model

| Item | Value |
|---|---|
| Deliverable | 11. Analytics model |
| Version | 1.1 |
| Date | 2026-11-30 |
| Authors | Shift Happens team, Faculty of Applied Mathematics and Informatics, Ivan Franko National University of Lviv |
| Related documents | [SRS](01-srs.md#32-functional), section 3.2 · [Architecture](02-architecture.md#56-analytics-service), section 5.6 · [Data model](05-data-model.md#8-batching), sections 8 and 9 · [Monitoring model](10-monitoring-alerting-model.md) |

**Revision history**

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-11-14 | Shift Happens team | First release for deliverable 11. |
| 1.1 | 2026-11-30 | Shift Happens team | Review fixes: one entity per funnel and nested steps (Funnel 1 counts slot openings); `TradeApproved` timing in Funnel 2, M-10 and M-11; claim outcomes from monitoring model O-03; counter metrics without org, location or member labels and their daily copy from CloudWatch; M-14 from Notification counters; M-16 from gateway access logs; Organization events, `invitation_facts` and the table list of section 2.3; rollup rule of `analytics-rollup`; no reads of other service databases; QuickSight dashboards on `analytics_db`; pseudonymous member IDs; dimensions aligned with the catalogue; core set of 15 metrics. |

## Contents

1. [Summary](#1-summary)
1. [Metric catalogue](#2-metric-catalogue)
1. [Funnels](#3-funnels)
1. [Collection and processing](#4-collection-and-processing)
1. [Dimensions](#5-dimensions)
1. [Privacy and data quality](#6-privacy-and-data-quality)
1. [Reports and dashboards](#7-reports-and-dashboards)
1. [Related documents](#8-related-documents)

## 1. Summary

The analytics model defines the functional metrics of Shift Happens: numbers that show if the product helps its users. It is different from the [monitoring model](10-monitoring-alerting-model.md), which measures the health of the infrastructure. The model has 16 metrics. Each metric has a definition, a unit, dimensions, a source, a processing mode and a link to the functional requirements. The product team owns all metrics. Three funnels join the metrics into the main user journeys.

The course asks for 10 to 15 functional metrics. The core set has 15 metrics (M-01 to M-15). M-16 is extra. It measures the general use of the product, not one scheduling flow.

The [architecture](02-architecture.md#56-analytics-service), section 5.6, uses other names for some metrics. The coverage rate and the fill rate are M-03 (filled slots divided by required slots). Unfilled shifts are M-04. The trade rate is M-08 to M-12.

The product goal is a schedule without double booking, fewer unfilled shifts and no trades that only exist in group chats ([SRS](01-srs.md#12-product-scope), section 1.2). Thus the metrics answer 4 questions:

| Question | Metrics |
|---|---|
| Do managers publish schedules in time, and are the shifts staffed? | M-01 to M-05 |
| Do employees use the self-service claim, and does it work? | M-06, M-07 |
| Do swaps and covers replace the group chat? | M-08 to M-12 |
| Are the rules, notifications and onboarding healthy? | M-13 to M-16 |

## 2. Metric catalogue

### 2.1 Table

| ID | Metric | Definition | Unit | Dimensions | Source | Mode | Related requirements |
|---|---|---|---|---|---|---|---|
| M-01 | Schedules published | Count of schedules that change to `PUBLISHED` | count per week | `org`, `location`, `time` (week) | `SchedulePublished` | Stream + rollup | REQ-FUNC-006, REQ-FUNC-008 |
| M-02 | Publication lead time | `week_start` minus `published_at` for each published schedule. Median and p10. | hours | `org`, `location`, `time` (week) | `SchedulePublished` | Stream + rollup | REQ-FUNC-008 |
| M-03 | Coverage rate | Filled slots divided by required slots of published shifts | ratio (0 to 1) | `org`, `location`, `position`, `time` (day, week) | `shift_facts` (events `SchedulePublished`, `ShiftChanged`, `AssignmentCreated`, `AssignmentCancelled`, `ShiftClaimed`) | Stream + rollup | REQ-FUNC-018, REQ-FUNC-009, REQ-FUNC-010 |
| M-04 | Unfilled shifts | Count of shifts with at least one open slot. A past shift counts with its state at `starts_at`. A future shift counts with its current state. | count | `org`, `location`, `position`, `time` (day, week) | `shift_facts` | Stream + rollup | REQ-FUNC-018 |
| M-05 | Time to fill an open slot | Time from the opening of a slot to its fill. A slot opens at `SchedulePublished` (each open slot of a shift), at `ShiftChanged` with a higher capacity, or at `AssignmentCancelled`. The next `AssignmentCreated` or `ShiftClaimed` of the shift fills the oldest open slot. Median and p90. | minutes | `org`, `location`, `position`, `fill_source`, `time` (day) | `slot_facts` | Stream | REQ-FUNC-009, REQ-FUNC-010 |
| M-06 | Claim success rate | Claim attempts with the outcome `CREATED` divided by all claim attempts | ratio | `outcome`, `time` (UTC day) | Counter `claim_attempts_total{outcome}` of the Scheduling service, copied daily to `claim_attempt_daily` | Counter + daily copy | REQ-FUNC-010, REQ-FUNC-016, REQ-REL-001 |
| M-07 | Claim conflict rate | Claim attempts with the outcome `SLOT_FILLED` or `ASSIGNMENT_OVERLAP` divided by all claim attempts | ratio | `outcome`, `time` (UTC day) | Same as M-06 | Counter + daily copy | REQ-FUNC-010, REQ-REL-001 |
| M-08 | Trade requests created | Count of trade requests | count per week | `org`, `location`, `type`, `time` (week) | `trade_facts` (`TradeRequested`) | Stream + rollup | REQ-FUNC-011, REQ-FUNC-012 |
| M-09 | Trade acceptance rate | Requests that a peer accepted (`accepted_at` is set) divided by requests created | ratio | `org`, `location`, `type`, `time` (week) | `trade_facts` (`TradeRequested`, `TradeAccepted`) | Stream + rollup | REQ-FUNC-013 |
| M-10 | Trade approval rate | Requests that a manager approved (final status `APPROVED` or `FAILED`) divided by requests that reached `PENDING_MANAGER` (`accepted_at` is set) | ratio | `org`, `location`, `type`, `role`, `time` (week) | `trade_facts` (`TradeAccepted`, `TradeApproved`, `TradeFailed`, `TradeRejected`) | Stream + rollup | REQ-FUNC-014 |
| M-11 | Manager decision time | `decided_at` minus `accepted_at` for requests that reached `PENDING_MANAGER` and ended in `APPROVED`, `FAILED` or `REJECTED`. `decided_at` is the time of the final event. Median and p90. | hours | `org`, `location`, `type`, `final_status`, `time` (week) | `trade_facts` (`accepted_at`, `decided_at`) | Rollup | REQ-FUNC-013, REQ-FUNC-014 |
| M-12 | Trade expiry and failure rate | Requests that end in `EXPIRED` or `FAILED` divided by requests created | ratio | `org`, `location`, `type`, `final_status`, `time` (week) | `trade_facts` (`TradeExpired`, `TradeFailed`) | Stream + rollup | REQ-FUNC-015 |
| M-13 | Labor rule violation and override rate | Violation rate: rule checks with the result `VIOLATION` divided by all rule checks. Override rate: manager assignments (`AssignmentCreated`) and trade approvals (`TradeApproved`) with an override divided by all manager assignments and trade approvals. | ratio | Violation rate: `rule`, `result`, `time` (UTC day). Override rate: `org`, `location`, `operation`, `time` (day). | Counter `rule_checks_total{rule,result}` of the Scheduling service, copied daily to `rule_check_daily`. `AssignmentCreated` with `overridden = true` and `TradeApproved` with an override, counted in `override_daily`. | Counter + daily copy (violation rate). Stream + rollup (override rate). | REQ-FUNC-016, REQ-FUNC-009, REQ-FUNC-014 |
| M-14 | Notification delivery and read rate | Delivery rate: deliveries with the outcome `DELIVERED` divided by all deliveries. Read rate: read notifications divided by deliveries with the outcome `DELIVERED`. | ratio | `notification_type`, `channel`, `time` (UTC day) | Counters `notification_deliveries_total{channel,type,outcome}` and `notifications_read_total{channel,type}` of the Notification service, copied daily to `notification_daily` | Counter + daily copy | REQ-FUNC-017 |
| M-15 | Invitation acceptance rate | Invitations with `MemberJoined` within 7 days after `MemberInvited` divided by invitations sent. An invitation without `MemberJoined` after 7 days counts as expired. | ratio | `org`, `role`, `time` (week of the invitation) | `invitation_facts` (`MemberInvited`, `MemberJoined`) | Stream | REQ-FUNC-001, REQ-FUNC-002 |
| M-16 | Weekly active members | Members with at least one authenticated request in an ISO week divided by all `ACTIVE` members | ratio | `org`, `location`, `role`, `time` (week) | Edge Gateway access logs in CloudWatch Logs (`orgId`, pseudonymous `userId`). A daily CloudWatch Logs Insights query sets `member_facts.last_active_date`. Location and role come from `member_facts`. | Daily log query | REQ-SEC-001 (sign-in), all |

### 2.2 Notes

- **Processing modes.** `Stream`: the consumer updates the facts for each event. `Stream + rollup`: the same, and the rollup job recomputes the previous local day. `Rollup`: the rollup job computes the value. `Counter + daily copy`: an OpenTelemetry counter goes to Amazon CloudWatch, and the rollup job copies its daily totals to `analytics_db`. `Daily log query`: a CloudWatch Logs Insights query of the rollup job ([section 4](#4-collection-and-processing)).
- **Metrics from events or from counters.** The Kafka events contain only successful business changes. A rejected claim, a rule check and a notification delivery are not events. Thus M-06, M-07 and the violation rate of M-13 use counters of the Scheduling service, and M-14 uses counters of the Notification service. These OpenTelemetry business metrics have fixed labels only: `outcome` for claim attempts, `rule` and `result` for rule checks, and `channel`, `type` and `outcome` (`DELIVERED`, `FAILED`) for notifications. They have no `orgId`, `locationId` or member label ([monitoring model](10-monitoring-alerting-model.md#3-how-the-metrics-are-collected), section 3). Thus these metrics are global values per UTC day, without a breakdown per organization or location.
- **Claim outcomes.** The `outcome` label of `claim_attempts_total` uses one fixed list. The [monitoring model](10-monitoring-alerting-model.md#21-table), O-03, defines it. A created claim has the outcome `CREATED`. A lock timeout counts as `SERVICE_UNAVAILABLE`. A replay of a stored idempotent response is not a new attempt. M-07 and O-03 read the same counter: O-03 raises the alerts, and M-07 shows the trend to the product team.
- **Gateway rejections.** The Edge Gateway rejects some requests before they reach the Scheduling service: 429 `RATE_LIMITED` and 400 `IDEMPOTENCY_KEY_MISSING`. These rejections are not claim attempts. O-04 (`rate_limit_rejections_total{policy="claims"}`) and the gateway status counters count them.
- **Daily copy of the counters.** Once a day, the rollup job reads the totals of the previous UTC day from CloudWatch (`GetMetricData`). It writes them to three global tables: `claim_attempt_daily` (M-06, M-07), `rule_check_daily` (M-13) and `notification_daily` (M-14). These tables hold no tenant data and have no `org_id`. The IAM role of the Analytics service has `cloudwatch:GetMetricData` ([deployment model](08-deployment-model.md#6-identity-access-and-encryption), section 6).
- **Event payloads and subscriptions.** v1 needs no new Kafka event. It needs these additive payload changes. Each change only adds optional fields, as the envelope rules allow ([architecture](02-architecture.md#66-event-envelope), section 6.6).
  - The `SchedulePublished` payload carries `shifts[]` with `shiftId`, `positionId`, `startsAt`, `endsAt`, `capacity` and `assignedCount`. The `ShiftChanged` payload carries the new `capacity`, `startsAt` and `positionId`. The Analytics service builds `shift_facts` and `slot_facts` from these fields.
  - The `MemberJoined` payload carries `invitationId`. The [SRS](01-srs.md#audit-events) already gives the invitation ID as audit data of the acceptance.
  - The Analytics service consumes `MemberInvited`, `MemberJoined`, `MembershipChanged` and `MemberDeactivated` from `organization.events.v1`, in addition to `LocationChanged` ([architecture](02-architecture.md#56-analytics-service), section 5.6).
- **Target values.** The team sets the first targets after the pilot. The values below are a starting point for the dashboards, not requirements.

| Metric | Starting target |
|---|---|
| M-02 Publication lead time | At least 72 h (median) |
| M-03 Coverage rate | At least 0.95 |
| M-05 Time to fill, `CLAIM` source | Median under 4 h |
| M-06 Claim success rate | Above 0.80 (a lower value means that shifts are too contested or the UI hides conflicts) |
| M-09 Trade acceptance rate | Above 0.60 |
| M-11 Manager decision time | Median under 12 h |
| M-12 Trade expiry and failure rate | Below 0.15 |
| M-14 Delivery rate | Above 0.99 for `IN_APP`, above 0.95 for `EMAIL` |
| M-15 Invitation acceptance rate | Above 0.70 |

### 2.3 Tables in `analytics_db`

The [data model](05-data-model.md#35-analytics-service), section 3.5, gives the columns and keys of these tables.

| Table | Content | Used by |
|---|---|---|
| `shift_facts` | One row per published shift: schedule, location, position, local day, start, capacity, assigned count and publication time | M-01 to M-04, Funnel 1 |
| `coverage_daily`, `coverage_weekly` | Required slots, filled slots and unfilled shifts per location and local day or week | M-03, M-04, API-12 |
| `slot_facts` | One row per opening of a slot. A fill closes the oldest open row of the shift and stores the assignment ID. An `AssignmentCancelled` of that assignment sets `released_at`, and a new row opens. A lower capacity removes the newest open rows. | M-05, Funnel 1 |
| `trade_facts` | One row per trade request: type, final status, `created_at`, `accepted_at`, `decided_at` and the role of the member who decided | M-08 to M-12, Funnel 2 |
| `override_daily` | Manager assignments and trade approvals, and the overrides among them, per location, local day and operation | M-13 (override rate) |
| `invitation_facts` | One row per invitation: role, `invited_at`, `joined_at` and the pseudonymous `user_id` of the member who joined | M-15, Funnel 3 |
| `member_facts` | One row per member: role, locations, `joined_at`, `deactivated_at`, `first_assignment_at` and `last_active_date` | M-16, Funnel 3 |
| `onboarding_weekly` (aggregate view) | Counts of the Funnel 3 steps per organization, role and week of the invitation, from `invitation_facts` and `member_facts` | M-15, Funnel 3 |
| `member_activity_weekly` | Active members and all `ACTIVE` members per organization, location, role and ISO week. The rollup job writes the row of a week after each daily log query, because `last_active_date` keeps only the last day. | M-16 |
| `claim_attempt_daily`, `rule_check_daily`, `notification_daily` | Global totals of the business counters per UTC day, without `org_id` | M-06, M-07, M-13 (violation rate), M-14 |

`member_facts` and `invitation_facts` are person-level tables. The dashboards read only their aggregates `onboarding_weekly` and `member_activity_weekly`, never the tables ([section 7](#7-reports-and-dashboards)).

## 3. Funnels

A funnel is an ordered list of steps. Each step uses a metric above or a fact table. All steps of a funnel count the same entity. Each step counts only the entities of the previous step that reach one more stage. The conversion is the ratio of the entities in a step to the entities in the previous step. Thus a conversion is never above 100 %. The numbers in the diagrams are an illustration with fixture data, not measured values.

### 3.1 Funnel 1: from published schedule to a staffed shift

**Question.** How many open slots become staffed shifts, and how fast?

The entity of all steps is a slot opening (a row of `slot_facts`). The cohort is the openings of the shifts that start in the reporting period.

| Step | Event or source | Metric | Entity |
|---|---|---|---|
| 1. Slot opens | `SchedulePublished` (open slots of each shift), `ShiftChanged` (higher capacity), `AssignmentCancelled` | M-05 (start) | Slot opening |
| 2. Slot filled before `starts_at` | `ShiftClaimed` (`fill_source` `CLAIM`), `AssignmentCreated` (`fill_source` `MANAGER`) | M-05 | Slot opening |
| 3. Slot still filled at `starts_at` | No `AssignmentCancelled` of the filling assignment before `starts_at` (`slot_facts.released_at`) | M-03, M-04 | Slot opening |

```mermaid
flowchart LR
  s1["1. Slots open<br/>120"] -->|"80 %"| s2["2. Filled before start<br/>96 (claim 60, manager 36)"]
  s2 -->|"95 %"| s3["3. Still filled at start<br/>91"]
  s1 -.->|"20 %"| x1["Not filled before start<br/>(unfilled shift)"]
  s2 -.->|"5 %"| x2["Released before start<br/>(AssignmentCancelled)"]
```

M-06 and M-07 show how many claim attempts fail, and why. They are not funnel steps, because one slot can get many attempts, and the counters have no slot ID.

Drop-offs and what they show:

| Drop-off | Likely reason | Action |
|---|---|---|
| Step 1 to 2 is low | Employees do not see the open slots, the notification is late, or the slot is not attractive | Check M-14, M-05 and M-06 |
| Few fills in step 2 come from claims (`CLAIM` against `MANAGER`) | Many conflicts (`SLOT_FILLED`) or rule violations | Check M-07 and M-13. Show the rule in the UI before the claim. |
| Step 2 to 3 is low | A manager cancels the assignment, or the member is deactivated (`AssignmentCancelled`) | Check the `AssignmentCancelled` count per location. Add a cancel reason in a later release. |

### 3.2 Funnel 2: trade request from creation to execution

**Question.** Do swaps and covers reach the final status, and where do they stop?

The entity of all steps is the trade request. The cohort is the requests created in the reporting period.

| Step | Event | Metric | Entity |
|---|---|---|---|
| 1. Request created | `TradeRequested` | M-08 | Trade request |
| 2. Accepted by a peer | `TradeAccepted` | M-09 | Trade request |
| 3. Approved by a manager | `TradeApproved` or `TradeFailed` (final status `APPROVED` or `FAILED`) | M-10 | Trade request |
| 4. Executed | `TradeApproved` (final status `APPROVED`) | M-12 | Trade request |

The manager approval (API-11) writes only the `ExecuteTrade` command, and the Analytics service does not consume `trade.commands.v1`. The Trade service writes `TradeApproved` after a successful execution and `TradeFailed` after a failed execution ([SRS](01-srs.md#b2-trade-request), appendix B.2). Both events come only after a manager approval. Thus step 3 counts a request when one of these events arrives, normally a few seconds after the approval.

```mermaid
flowchart LR
  t1["1. Created<br/>100"] -->|"65 %"| t2["2. Accepted<br/>65"]
  t2 -->|"85 %"| t3["3. Approved<br/>55"]
  t3 -->|"98 %"| t4["4. Executed<br/>54"]
  t1 -.->|"35 %"| x1["Declined, cancelled<br/>or expired"]
  t2 -.->|"15 %"| x2["Rejected, cancelled<br/>or expired"]
  t3 -.->|"2 %"| x3["Failed<br/>(rule or conflict)"]
```

| Drop-off | Likely reason | Action |
|---|---|---|
| Step 1 to 2 is low | No peer answers, the offer is unattractive, or the cutoff is too short | Check `EXPIRED` count in M-12 and the `tradeCutoffHours` setting |
| Step 2 to 3 is low | Managers do not decide in time, or they reject often | Check M-11 and M-10. Send a reminder to the manager. |
| Step 3 to 4 is low | The execution fails because a rule or an overlap appeared after the acceptance | Check `TradeFailed` (M-12 with `final_status` `FAILED`) and M-13 |

### 3.3 Funnel 3: onboarding of a new member

**Question.** Does an invited person become an active user?

The entity of all steps is the invitation. From step 2, `invitation_facts.user_id` links the invitation to the row of the member in `member_facts`. The cohort is the invitations sent in one week. The aggregate view `onboarding_weekly` counts the steps per organization, role and cohort week. The counts of a cohort can still grow when a member becomes active or gets a first assignment later.

| Step | Event or source | Metric | Entity |
|---|---|---|---|
| 1. Invitation sent | `MemberInvited` (`invitation_facts.invited_at`) | M-15 (denominator) | Invitation |
| 2. Accepted within 7 days | `MemberJoined` (`invitation_facts.joined_at`) | M-15 | Invitation |
| 3. Member active on a later day | `member_facts.last_active_date` after the day of `joined_at` | `member_facts` (source of M-16) | Invitation |
| 4. Member has a first assignment | `AssignmentCreated`, `ShiftClaimed` (`member_facts.first_assignment_at`) | `member_facts` | Invitation |

```mermaid
flowchart LR
  o1["1. Invited<br/>50"] -->|"72 %"| o2["2. Accepted in 7 days<br/>36"]
  o2 -->|"92 %"| o3["3. Active on a later day<br/>33"]
  o3 -->|"85 %"| o4["4. First shift<br/>28"]
  o1 -.->|"28 %"| ox["Expired<br/>(no acceptance in 7 days)"]
```

## 4. Collection and processing

```mermaid
flowchart LR
  subgraph producers["Event producers"]
    sch["Scheduling service"]
    trd["Trade service"]
    org["Organization service"]
  end
  ntf["Notification service"]
  gw["Edge Gateway"]
  kafka[["Kafka topics<br/>(7 days)"]]
  otel["OpenTelemetry business<br/>counters"]
  cw["Amazon CloudWatch<br/>metrics"]
  logs["CloudWatch Logs<br/>(gateway access logs)"]
  subgraph ana["Analytics service"]
    stream["Stream consumers<br/>(update facts per event)"]
    batch["Rollup job analytics-rollup<br/>(hourly, per local night)"]
  end
  db[("analytics_db")]
  api["API-12<br/>coverage"]
  qs["Product dashboards<br/>(Amazon QuickSight)"]

  sch & trd & org --> kafka
  kafka --> stream --> db
  sch & ntf --> otel --> cw
  gw --> logs
  cw -->|"daily copy<br/>(GetMetricData)"| batch
  logs -->|"daily Logs Insights<br/>query"| batch
  batch --> db
  db --> api
  db -->|"read-only user<br/>analytics_reporting"| qs
```

| Step | Description |
|---|---|
| 1. Event | A service writes the event to its outbox in the same transaction as the business change ([architecture](02-architecture.md#63-transactional-outbox-and-relay), section 6.3). The Notification service produces no events. |
| 2. Stream | The Analytics service consumes `scheduling.events.v1`, `trade.events.v1` and `organization.events.v1` with its own consumer group. For each event, in one transaction, it updates the fact tables, the `coverage_daily` and `coverage_weekly` rows of the local day of the changed shift (also for future days) and `location_watermarks`. The normal lag is below 5 s. |
| 3. Rollup | The rollup job `analytics-rollup` runs every hour. For each location where the local time is 02:00 or later and `location_watermarks.last_rollup_date` is earlier than the previous local day, it recomputes the rollup rows of the previous local day. Then it sets `last_rollup_date`. A skipped hour, for example at a DST change, is caught up at the next run. One replica runs the job at a time (Kubernetes Lease and fencing token, [concurrency](04-concurrency.md#9-cs-6-background-jobs-run-exactly-once-on-n-replicas), CS-6). |
| 4. Business counters | The Scheduling service (claim attempts, rule checks) and the Notification service (deliveries, reads) write counters through OpenTelemetry to Amazon CloudWatch. At its first run after 01:00 UTC, the rollup job copies the totals of the previous UTC day with `GetMetricData` to `claim_attempt_daily`, `rule_check_daily` and `notification_daily`. |
| 5. Member activity | The Edge Gateway writes a structured access log line for each request to CloudWatch Logs, with `orgId` and the pseudonymous `userId`. At the same run, the rollup job starts a CloudWatch Logs Insights query on the gateway log group for the previous UTC day. The result sets `member_facts.last_active_date`. Then the job writes the row of that ISO week in `member_activity_weekly`. The IAM role of the Analytics service allows `logs:StartQuery` and `logs:GetQueryResults` on this log group only ([deployment model](08-deployment-model.md#6-identity-access-and-encryption), section 6). No metric label carries a member ID or an organization ID. |
| 6. Serve | API-12 serves the coverage metrics M-03 and M-04 to managers. The product dashboards read all metrics from `analytics_db` only ([section 7](#7-reports-and-dashboards)). |
| 7. Replay and restore | The rollup job recomputes the previous local day only. A replay of the last 7 days from Kafka repairs older errors in the facts. Rows older than 7 days are final, because a shift cannot change after its start. A full restore of `analytics_db` uses its own RDS backup and then a Kafka replay of the last 7 days ([resiliency model](06-resiliency-model.md#72-restore-after-an-operator-error-or-data-corruption), section 7.2). The daily copy and the log query can run again for a past day while CloudWatch keeps the data (metrics 15 months, logs 30 days). The Analytics service never reads `scheduling_db`, `trade_db` or `notification_db`. |

The model uses both processing styles on purpose. The stream gives fresh values for the current and future days. The batch gives exact values for past days, and it is simple to repeat after an error.

## 5. Dimensions

| Dimension | Values | Used by |
|---|---|---|
| `org` | Organization ID | M-01 to M-05, M-08 to M-12, M-13 (override rate), M-15, M-16 |
| `location` | Location ID | M-01 to M-05, M-08 to M-12, M-13 (override rate), M-16 |
| `position` | Position ID | M-03, M-04, M-05 |
| `time` | Day or ISO week. M-01 to M-05, M-08 to M-12 and the override rate of M-13 use the time zone of the location. The counter metrics (M-06, M-07, the violation rate of M-13, M-14), M-15 and M-16 use UTC. | All metrics |
| `role` | `EMPLOYEE`, `MANAGER`, `ADMIN`. For M-10, the role of the member who decided. | M-10, M-15, M-16 |
| `type` | Trade type: `SWAP`, `COVER` | M-08 to M-12 |
| `fill_source` | `MANAGER`, `CLAIM` | M-05 |
| `outcome` | Claim outcome, from one fixed list ([monitoring model](10-monitoring-alerting-model.md#21-table), O-03) | M-06, M-07 |
| `rule` | `MIN_REST`, `MAX_WEEKLY_HOURS`, `MAX_SHIFT_HOURS` | M-13 (violation rate) |
| `result` | Result of a rule check: `PASS`, `VIOLATION` | M-13 (violation rate) |
| `operation` | Operation with an override: `ASSIGN`, `TRADE_APPROVAL` | M-13 (override rate) |
| `notification_type` | Event type that created the notification (counter label `type`) | M-14 |
| `channel` | `IN_APP`, `WEB_PUSH`, `EMAIL` | M-14 |
| `final_status` | Final status of a trade request: `APPROVED`, `REJECTED`, `CANCELLED`, `EXPIRED`, `FAILED` | M-11, M-12 |

## 6. Privacy and data quality

| Rule | Description |
|---|---|
| IDs only | The analytics tables hold IDs, not names or emails ([data model](05-data-model.md#51-data-classes), class D6). The member ID is pseudonymous. Only the person-level tables `member_facts` and `invitation_facts` hold it. |
| Tenant isolation | Every tenant table has `org_id` and row-level security, and API-12 returns only the data of the caller's organization (REQ-SEC-002, [architecture](02-architecture.md#72-multi-tenancy), section 7.2). The global counter copies `claim_attempt_daily`, `rule_check_daily` and `notification_daily` hold no tenant data and have no `org_id`. A comparison between organizations is not part of v1. |
| Aggregation | Managers see per-location values through API-12. The product team sees aggregate values only: the database user `analytics_reporting` of the dashboards cannot read `member_facts` and `invitation_facts`. No report shows the values of one member. |
| Retention | The [data model](05-data-model.md#52-retention-policy), section 5.2, gives the retention of the analytics tables (facts and rollups: 3 years). CloudWatch keeps the business counters for 15 months. |
| Deletion | After a deletion request, the member keeps only a pseudonymous ID in `member_facts` and `invitation_facts`. The name and email are not in the analytics database ([SRS](01-srs.md#34-compliance), section 3.4). |
| Idempotent updates | Every consumer uses `processed_events`, so a duplicate event does not change a metric. The daily copy and the log query overwrite the rows of their day, so a second run gives the same values. |
| Late events | The rollup job recomputes the previous local day. A replay of the last 7 days from Kafka repairs older errors. Rows older than 7 days are final, because a shift cannot change after its start. |
| Freshness | Each answer carries `asOf`. A dashboard shows the age of the data. |
| Synthetic traffic | The analytics exclude the synthetic monitoring organization of the canary ([monitoring model](10-monitoring-alerting-model.md#21-table), O-16). The services do not count its requests in the business counters. The Analytics service skips its events and its log lines. Its ID is in the service configuration. |
| Reconciliation | Before the rollup job overwrites the coverage rows of the previous local day, it compares the values that the stream wrote with the values that it recomputes from `shift_facts`. It writes the largest relative difference of the run as the gauge `analytics_reconciliation_diff_ratio{check="coverage"}`. A difference above 0.5 % raises a P3 warning ([monitoring model](10-monitoring-alerting-model.md#52-alert-rules), O-17 and A-15). The check reads only `analytics_db`. |

## 7. Reports and dashboards

Managers see the coverage report in the product (API-12 and the SPA). The team builds the other reports as product dashboards in Amazon QuickSight (Enterprise). QuickSight reads only `analytics_db`. It connects through a VPC connection in the private data subnets with the read-only database user `analytics_reporting`, which cannot read the person-level tables ([deployment model](08-deployment-model.md#3-resource-types-and-their-roles), section 3). The product team signs in to QuickSight through IAM Identity Center with MFA ([security model](07-security-model.md#22-trust-boundaries), section 2.2). Reports for managers beyond coverage come in a later release through the SPA, not through QuickSight.

| Report | Audience | Metrics | Refresh |
|---|---|---|---|
| Coverage per location (API-12 and the SPA chart) | Manager, Admin | M-03, M-04 | Stream, `asOf` shown |
| Schedule health | Product team | M-01, M-02, M-05 | Hourly |
| Self-service and claims | Product team | M-06, M-07, Funnel 1 | Daily |
| Trades | Product team | M-08 to M-12, Funnel 2 | Hourly |
| Rules and overrides | Product team | M-13 | Daily |
| Onboarding and activity | Product team | M-15, M-16, Funnel 3 | Daily |
| Notification effectiveness | Product team | M-14 | Daily |

## 8. Related documents

| Document | Content |
|---|---|
| [SRS](01-srs.md) | Functional requirements that the metrics refer to |
| [Architecture](02-architecture.md) | Analytics service, topics, outbox |
| [Data model](05-data-model.md) | Tables of `analytics_db`, batching and streaming |
| [Resiliency model](06-resiliency-model.md) | Restore of `analytics_db` |
| [Security model](07-security-model.md) | Access of the product team to the dashboards |
| [Deployment model](08-deployment-model.md) | QuickSight, its network path and the IAM rights of the Analytics service |
| [Monitoring and alerting model](10-monitoring-alerting-model.md) | Operational metrics (this document covers functional metrics), claim outcome list (O-03), reconciliation gauge (O-17) |
