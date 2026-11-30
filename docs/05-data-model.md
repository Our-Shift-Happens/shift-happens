# Shift Happens data model

| Item | Value |
|---|---|
| Deliverable | 7. Data model |
| Version | 1.1 |
| Date | 2026-11-30 |
| Authors | Shift Happens team, Faculty of Applied Mathematics and Informatics, Ivan Franko National University of Lviv |
| Related documents | [Architecture](02-architecture.md), section 7 · [Concurrency patterns](04-concurrency.md) · [SRS](01-srs.md), section 3.4 · [Deployment model](08-deployment-model.md), section 9.2 |

**Revision history**

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-11-14 | Shift Happens team | First release for deliverable 7. |
| 1.1 | 2026-11-30 | Shift Happens team | Review fixes: tables, keys and constraints aligned with the DDL of the concurrency patterns (job tables, `reminders_sent`, `outbox`, `idempotency_records`, `coverage_daily`, deferrable `assignment_no_overlap`); `org_id` and row-level security on every tenant table; missing columns and tables (invitation and member locations and positions, `invitation_facts`, `override_daily`, `member_activity_weekly`); global counter tables without `org_id` and the reporting user `analytics_reporting`; no partitions for `notifications` and `deliveries`; all tables classified; 7-day backups in two Regions; one transaction per consumed event; DST-safe rollup rule; table count per database. |

## Contents

1. [Summary](#1-summary)
1. [Entity-relationship diagrams](#2-entity-relationship-diagrams)
1. [Entity descriptions](#3-entity-descriptions)
1. [Indexes, constraints and partitions](#4-indexes-constraints-and-partitions)
1. [Data classification and retention policy](#5-data-classification-and-retention-policy)
1. [Consistency](#6-consistency)
1. [Consensus](#7-consensus)
1. [Batching](#8-batching)
1. [Streaming](#9-streaming)
1. [Related documents](#10-related-documents)

## 1. Summary

The [architecture](02-architecture.md) gives each service its own PostgreSQL database. This document defines the entities of these databases, their keys and constraints, the data classes with their retention rules, and the data movement rules: consistency, consensus, batching and streaming.

| Item | Value |
|---|---|
| Databases | 5 (`organization_db`, `scheduling_db`, `trade_db`, `notification_db`, `analytics_db`), each on Amazon RDS for PostgreSQL 16, Multi-AZ |
| Entities in this document | 60 tables in 5 databases. The [ER diagrams](#2-entity-relationship-diagrams) show 50 of them. The other 10 are copies of the [shared technical tables](#36-shared-technical-tables). [Section 3.7](#37-tables-per-database) gives the count per database. |
| Tenant key | `org_id` on every tenant table, with row-level security ([architecture](02-architecture.md), section 7.2). [Section 4](#4-indexes-constraints-and-partitions) lists the technical and global tables without `org_id`. |
| IDs | UUID v7 (time-ordered). The ID of a member is the Cognito `sub`. |
| Times | `timestamptz` in UTC. A location has an IANA time zone for local days and weeks. |
| Cross-service references | By ID only. No foreign key crosses a database. |
| Messaging | Transactional outbox, Kafka, idempotent consumers ([architecture](02-architecture.md), section 6) |

## 2. Entity-relationship diagrams

Each diagram shows the tables of one database. It shows all tables of the database except the shared technical tables `outbox`, `processed_events` and `audit_log`. Their columns are the same in each database, so [section 3.6](#36-shared-technical-tables) gives them once. The text under each diagram names the shared tables of the database.

A solid line is a foreign key. A dashed line is a logical relation without a database constraint: a rollup, or a reference to a local replica. A reference to a table of another service has no line ([section 2.6](#26-references-between-databases)).

### 2.1 Organization service (`organization_db`)

```mermaid
erDiagram
  organizations ||--o{ locations : has
  organizations ||--o{ memberships : has
  organizations ||--o{ invitations : issues
  organizations ||--o{ labor_policies : defines
  locations ||--o{ positions : offers
  locations |o--o| labor_policies : overrides
  memberships ||--o{ membership_locations : works_at
  locations ||--o{ membership_locations : hosts
  memberships ||--o{ membership_positions : qualified_for
  positions ||--o{ membership_positions : needs
  invitations ||--o{ invitation_locations : grants
  locations ||--o{ invitation_locations : offered_in
  invitations ||--o{ invitation_positions : grants
  positions ||--o{ invitation_positions : offered_for

  organizations {
    uuid id PK "the org_id of all tenant rows"
    text name
    timestamptz created_at
  }
  locations {
    uuid id PK
    uuid org_id FK
    text name
    text time_zone "IANA name"
  }
  positions {
    uuid id PK
    uuid org_id FK
    uuid location_id FK
    text name
  }
  labor_policies {
    uuid id PK
    uuid org_id FK
    uuid location_id FK "null means organization default"
    int min_rest_hours
    int max_weekly_hours
    int max_shift_hours
    int trade_cutoff_hours
    int trade_ttl_hours
  }
  memberships {
    uuid user_id PK "Cognito sub"
    uuid org_id FK
    text display_name
    text email
    text role "EMPLOYEE, MANAGER, ADMIN"
    text status "ACTIVE, DEACTIVATED"
    timestamptz joined_at
    timestamptz deactivated_at
  }
  membership_locations {
    uuid user_id PK, FK
    uuid location_id PK, FK
    uuid org_id
  }
  membership_positions {
    uuid user_id PK, FK
    uuid position_id PK, FK
    uuid org_id
  }
  invitations {
    uuid id PK
    uuid org_id FK
    text email
    text role
    bytea token_hash "SHA-256"
    timestamptz created_at
    timestamptz expires_at
    text status "PENDING, ACCEPTED, EXPIRED"
  }
  invitation_locations {
    uuid invitation_id PK, FK
    uuid location_id PK, FK
    uuid org_id
  }
  invitation_positions {
    uuid invitation_id PK, FK
    uuid position_id PK, FK
    uuid org_id
  }
  idempotency_records {
    uuid user_id PK
    uuid key PK
    char(64) fingerprint "SHA-256, hex"
    smallint status_code
    jsonb response_body
    timestamptz created_at
  }
```

The shared tables `audit_log` and `outbox` also exist in this database. `idempotency_records` stores the response of API-01 when the request has the optional key ([concurrency patterns](04-concurrency.md), CS-4).

### 2.2 Scheduling service (`scheduling_db`)

```mermaid
erDiagram
  schedules ||--o{ shifts : contains
  shifts ||--o{ assignments : staffed_by
  employee_weeks ||..o{ assignments : sums_minutes_of
  member_replica ||..o{ assignments : works
  location_replica ||..o{ schedules : plans
  position_replica ||..o{ shifts : staffs

  schedules {
    uuid id PK
    uuid org_id
    uuid location_id
    date week_start "local Monday"
    text status "DRAFT, PUBLISHED"
    int version
    timestamptz created_at
    timestamptz updated_at
    timestamptz published_at
  }
  shifts {
    uuid id PK
    uuid org_id
    uuid schedule_id FK
    uuid position_id
    timestamptz starts_at
    timestamptz ends_at
    int capacity
    int assigned_count
    text note
    int version
    timestamptz updated_at
  }
  assignments {
    uuid id PK
    uuid org_id
    uuid shift_id FK
    uuid employee_id
    text status "ACTIVE, CANCELLED"
    text source "MANAGER, CLAIM, TRADE"
    boolean overridden
    uuid trade_lock "trade request ID"
    timestamptz trade_lock_expires_at
    tstzrange period
    timestamptz created_at
  }
  employee_weeks {
    uuid org_id PK
    uuid employee_id PK
    date week_start PK
    int assigned_minutes
  }
  member_replica {
    uuid user_id PK
    uuid org_id
    text role
    text status "ACTIVE, DEACTIVATED"
    uuid_array location_ids
    uuid_array position_ids "qualified positions"
  }
  location_replica {
    uuid location_id PK
    uuid org_id
    text time_zone
  }
  position_replica {
    uuid position_id PK
    uuid org_id
    uuid location_id
  }
  labor_policy_replica {
    uuid id PK
    uuid org_id
    uuid location_id "null means organization default"
    int min_rest_hours
    int max_weekly_hours
    int max_shift_hours
    int trade_cutoff_hours
    int trade_ttl_hours
  }
  idempotency_records {
    uuid user_id PK
    uuid key PK
    char(64) fingerprint "SHA-256, hex"
    smallint status_code
    jsonb response_body
    timestamptz created_at
  }
```

`employee_weeks` holds the sum of the minutes of the `ACTIVE` assignments of one employee in one schedule week (CS-1). The replicas have the columns of the source tables in `organization_db` that the rule engine needs. The shared tables `audit_log`, `outbox` and `processed_events` also exist in this database.

### 2.3 Trade service (`trade_db`)

```mermaid
erDiagram
  trade_requests ||--o{ trade_request_transitions : records
  job_fences ||--o{ job_runs : logs

  trade_requests {
    uuid id PK
    uuid org_id
    uuid location_id
    text type "SWAP, COVER"
    text status "PENDING_PEER, PENDING_MANAGER, EXECUTING, APPROVED, REJECTED, CANCELLED, EXPIRED, FAILED"
    uuid requester_id
    uuid offered_assignment_id
    uuid requested_assignment_id "null for COVER"
    uuid target_employee_id "null for open COVER"
    uuid accepted_by
    text message
    timestamptz shift_starts_at
    timestamptz expires_at
    int version
    timestamptz created_at
    timestamptz updated_at
  }
  trade_request_transitions {
    uuid id PK
    uuid org_id
    uuid trade_request_id FK
    text from_status
    text to_status
    uuid actor_id
    text reason_code
    timestamptz occurred_at
  }
  idempotency_records {
    uuid user_id PK
    uuid key PK
    char(64) fingerprint "SHA-256, hex"
    smallint status_code
    jsonb response_body
    timestamptz created_at
  }
  job_fences {
    text job PK "trade-expiry"
    bigint max_token
  }
  job_runs {
    bigint id PK
    text job FK
    bigint fencing_token
    text holder "pod name"
    timestamptz started_at
    timestamptz finished_at
    int rows_changed
  }
```

The shared tables `audit_log`, `outbox` and `processed_events` also exist in this database. The sequence `job_fencing_token_seq` gives the fencing tokens (CS-6).

### 2.4 Notification service (`notification_db`)

```mermaid
erDiagram
  recipients ||--o{ notifications : receives
  notifications ||..o{ deliveries : sent_as
  recipients ||--o{ notification_preferences : sets
  recipients ||--o{ push_subscriptions : owns
  recipients ||--o{ upcoming_assignments : will_work
  recipients ||..o{ reminders_sent : reminded
  job_fences ||--o{ job_runs : logs

  recipients {
    uuid user_id PK
    uuid org_id
    text email "null after deactivation"
    text role
    text status "ACTIVE, DEACTIVATED"
    uuid_array location_ids
    uuid_array position_ids "qualified positions"
  }
  notifications {
    uuid id PK
    uuid org_id
    uuid recipient_id FK
    text type
    jsonb data
    uuid source_event_id "unique with recipient"
    timestamptz created_at
    timestamptz read_at
  }
  deliveries {
    uuid event_id PK
    uuid recipient_id PK
    text channel PK "IN_APP, WEB_PUSH, EMAIL"
    uuid org_id
    text status "PENDING, SENT, FAILED"
    int attempts
    timestamptz next_attempt_at
    timestamptz sent_at
  }
  notification_preferences {
    uuid recipient_id PK, FK
    text type PK
    uuid org_id
    text_array channels
  }
  push_subscriptions {
    uuid id PK
    uuid org_id
    uuid recipient_id FK
    text endpoint
    text p256dh_key
    text auth_key
    timestamptz created_at
  }
  upcoming_assignments {
    uuid assignment_id PK
    uuid org_id
    uuid shift_id
    uuid recipient_id FK
    timestamptz starts_at
  }
  reminders_sent {
    uuid shift_id PK
    uuid employee_id PK
    bigint fencing_token
    timestamptz sent_at
  }
  job_fences {
    text job PK "shift-reminders"
    bigint max_token
  }
  job_runs {
    bigint id PK
    text job FK
    bigint fencing_token
    text holder "pod name"
    timestamptz started_at
    timestamptz finished_at
    int rows_changed
  }
```

The relation between `notifications` and `deliveries` is logical (dashed line). It has no foreign key. The fan-out of CS-5 writes both rows for one event in one transaction, and `processed_events` blocks a second fan-out of the same event. A delivery finds its notification by `event_id` = `source_event_id` and by `recipient_id`. The shared table `processed_events` also exists in this database. The sequence `job_fencing_token_seq` gives the fencing tokens (CS-6).

### 2.5 Analytics service (`analytics_db`)

```mermaid
erDiagram
  shift_facts ||--o{ slot_facts : opens
  shift_facts }o..|| coverage_daily : rolls_up_into
  coverage_daily }o..|| coverage_weekly : rolls_up_into
  location_replica ||..o{ shift_facts : times_in
  location_replica ||..|| location_watermarks : tracks
  invitation_facts |o..o| member_facts : joins_as
  member_facts }o..o{ member_activity_weekly : counted_in
  job_fences ||--o{ job_runs : logs

  shift_facts {
    uuid shift_id PK
    uuid org_id
    uuid location_id
    uuid position_id
    uuid schedule_id
    date day "local day of starts_at"
    timestamptz starts_at
    int capacity
    int assigned_count
    timestamptz published_at
  }
  slot_facts {
    uuid opening_id PK
    uuid org_id
    uuid location_id
    uuid shift_id FK
    timestamptz opened_at
    uuid assignment_id "the assignment that filled the slot"
    timestamptz filled_at
    text fill_source "MANAGER, CLAIM"
    timestamptz released_at
  }
  coverage_daily {
    uuid location_id PK
    date day PK "local day"
    uuid org_id
    int required_slots
    int filled_slots
    int unfilled_shifts
    bigint fencing_token
  }
  coverage_weekly {
    uuid location_id PK
    date week_start PK
    uuid org_id
    int required_slots
    int filled_slots
    int unfilled_shifts
    bigint fencing_token
  }
  trade_facts {
    uuid trade_request_id PK
    uuid org_id
    uuid location_id
    text type
    text final_status
    timestamptz created_at
    timestamptz accepted_at
    timestamptz decided_at
    text decided_by_role
  }
  override_daily {
    uuid location_id PK
    date day PK "local day"
    text operation PK "ASSIGN, TRADE_APPROVAL"
    uuid org_id
    int operations
    int overrides
  }
  location_watermarks {
    uuid location_id PK
    uuid org_id
    timestamptz as_of
    date last_rollup_date
  }
  location_replica {
    uuid location_id PK
    uuid org_id
    text time_zone
  }
  invitation_facts {
    uuid invitation_id PK
    uuid org_id
    text role
    timestamptz invited_at
    timestamptz joined_at "null until MemberJoined"
    uuid user_id "pseudonymous ID, null until MemberJoined"
  }
  member_facts {
    uuid org_id PK
    uuid user_id PK "pseudonymous ID"
    text role
    uuid_array location_ids
    timestamptz joined_at
    timestamptz deactivated_at
    timestamptz first_assignment_at
    date last_active_date
  }
  member_activity_weekly {
    uuid org_id PK
    uuid location_id PK
    text role PK
    date week_start PK "Monday of the ISO week, UTC"
    int active_members
    int members
  }
  claim_attempt_daily {
    date utc_date PK
    text outcome PK
    bigint attempts
  }
  rule_check_daily {
    date utc_date PK
    text rule PK
    text result PK
    bigint checks
  }
  notification_daily {
    date utc_date PK
    text type PK
    text channel PK
    text outcome PK
    bigint count
  }
  job_fences {
    text job PK "analytics-rollup"
    bigint max_token
  }
  job_runs {
    bigint id PK
    text job FK
    bigint fencing_token
    text holder "pod name"
    timestamptz started_at
    timestamptz finished_at
    int rows_changed
  }
```

`claim_attempt_daily`, `rule_check_daily` and `notification_daily` are global tables. They hold the daily totals of all organizations and have no `org_id` ([section 3.5](#35-analytics-service)). The aggregate view `onboarding_weekly` is not a table, so the diagram leaves it out. The shared table `processed_events` also exists in this database. The sequence `job_fencing_token_seq` gives the fencing tokens (CS-6).

### 2.6 References between databases

The services refer to each other's data by ID. The consumer keeps a local replica when it needs more than the ID.

| From (column) | To | How the service gets the data |
|---|---|---|
| `schedules.location_id`, `shifts.position_id` | `locations`, `positions` in `organization_db` | `location_replica`, `position_replica` |
| `assignments.employee_id` | `memberships.user_id` in `organization_db` | `member_replica` |
| `member_replica.location_ids`, `position_ids`, `recipients.location_ids`, `position_ids` | `membership_locations`, `membership_positions` in `organization_db` | Events `MemberJoined` and `MembershipChanged` on `organization.events.v1` |
| `trade_requests.offered_assignment_id`, `requested_assignment_id` | `assignments.id` in `scheduling_db` | Internal API "verify assignment", then the saga ([concurrency patterns](04-concurrency.md), CS-3) |
| `notifications.recipient_id` | `memberships.user_id` in `organization_db` | `recipients` |
| `upcoming_assignments.assignment_id` | `assignments.id` in `scheduling_db` | Events `AssignmentCreated` and `ShiftClaimed` (new row), `AssignmentCancelled` (delete the row), `TradeExecuted` (new `recipient_id` of each moved assignment) and `ShiftChanged` (new `starts_at`) |
| `shift_facts.shift_id`, `slot_facts.shift_id`, `trade_facts.trade_request_id` | `shifts`, `trade_requests` | Events on `scheduling.events.v1` and `trade.events.v1` |
| `invitation_facts.invitation_id`, `member_facts.user_id` | `invitations`, `memberships` in `organization_db` | Events `MemberInvited`, `MemberJoined`, `MembershipChanged` and `MemberDeactivated` on `organization.events.v1` |
| `claim_attempt_daily`, `rule_check_daily`, `notification_daily`, `member_facts.last_active_date` | No table. Counters in Amazon CloudWatch and the access logs of the Edge Gateway. | Daily copy by the `analytics-rollup` job ([section 8](#8-batching)) |

## 3. Entity descriptions

### 3.1 Organization service

| Entity | Purpose | Key columns and rules |
|---|---|---|
| `organizations` | One tenant. The root of all tenant data. | `id` is the `org_id` of all tenant rows. `name` is unique per deployment. |
| `locations` | A workplace with a time zone. | `time_zone` is an IANA name. All local days and weeks use it. |
| `positions` | A job type at one location. | Unique on `(location_id, name)`. |
| `labor_policies` | Labor rules of the organization (`location_id` is null) or of one location. | A location row overrides the organization row. One default per organization and at most one override per location ([section 4](#4-indexes-constraints-and-partitions)). Values have checks, for example `min_rest_hours BETWEEN 0 AND 24`. |
| `memberships` | The link between a Cognito user and an organization. | `user_id` is the Cognito `sub`. One role per row. `display_name` and `email` are personal data. `joined_at` is the time of API-02. |
| `membership_locations`, `membership_positions` | The locations of a member and the positions that the member can work. | Link tables, so queries by location use indexes. |
| `invitations` | An offer to join. | Only the SHA-256 hash of the token is stored. `expires_at` is 7 days after `created_at`. |
| `invitation_locations`, `invitation_positions` | The locations and positions of an invitation. | API-02 copies them to `membership_locations` and `membership_positions`. |
| `idempotency_records` | The stored response of API-01 with the optional key. | Same columns as in the Scheduling service. |

### 3.2 Scheduling service

| Entity | Purpose | Key columns and rules |
|---|---|---|
| `schedules` | The plan of one location for one week. | Unique on `(location_id, week_start)`. `version` for optimistic locking (CS-2). |
| `shifts` | A time interval for one position with a capacity. | Check `ends_at > starts_at` and `assigned_count BETWEEN 0 AND capacity` (`shift_capacity_check`). `version` for optimistic locking. |
| `assignments` | The link of an employee to a shift. | `period` is `tstzrange(starts_at, ends_at, '[)')`. The exclusion constraint `assignment_no_overlap` (deferrable, CS-3) blocks overlapping `ACTIVE` rows of one employee (CS-1). `trade_lock` and `trade_lock_expires_at` hold the semantic lock of a pending trade. |
| `employee_weeks` | Assigned minutes of one employee in one schedule week. | Primary key `(org_id, employee_id, week_start)`. CS-1 locks this row after the shift row. It makes the weekly hour rule a single-row check. |
| `member_replica`, `location_replica`, `position_replica`, `labor_policy_replica` | Local copies of Organization data. | Updated from `organization.events.v1`. Read only for the rule engine. `member_replica` holds the location IDs and the qualified position IDs of each member, for the location scope and the `POSITION_NOT_QUALIFIED` check. |
| `idempotency_records` | The stored response of an idempotent request (API-08, and API-04 with a key). | Columns of [concurrency patterns](04-concurrency.md), CS-4. Primary key `(user_id, key)`. Deleted after 24 h. |

### 3.3 Trade service

| Entity | Purpose | Key columns and rules |
|---|---|---|
| `trade_requests` | A swap or cover request and its state. | `status` follows the state machine in the [SRS](01-srs.md), appendix B.2. A conditional update on the expected `status` protects each transition. |
| `trade_request_transitions` | History of each status change. | Append only. It holds the actor and the time, and it supports the audit of a trade. |
| `idempotency_records` | The stored response of API-09. | Same columns as in the Scheduling service. The stored response body holds the ID of the created trade request. |
| `job_fences`, `job_runs` | The fence and the run log of the trade expiry job `trade-expiry` (CS-6). | `job_fences` has one row per job with `max_token`. A new leader takes the next value of `job_fencing_token_seq` and raises `max_token`. `job_runs` has one row per run. |

### 3.4 Notification service

| Entity | Purpose | Key columns and rules |
|---|---|---|
| `recipients` | Local copy of the members: email, role, locations, positions, status. | Updated from `MemberJoined`, `MembershipChanged` and `MemberDeactivated`. Includes the email for the `EMAIL` channel. `location_ids` and `position_ids` find the employees of a location, the qualified colleagues for an open cover and the managers of a location. At `MemberDeactivated`, the service clears `email` and sets `status` to `DEACTIVATED`. The row stays without `email`, so that `notifications` and `deliveries` keep a valid reference. |
| `notifications` | One message to one member. | `source_event_id` links the message to the event that caused it. A reminder uses a new ID. Unique on `(source_event_id, recipient_id)`. |
| `deliveries` | One send record per event, member and channel. | The unique key `(event_id, recipient_id, channel)` is the primary key. It blocks a second send after a restart (CS-5). The channel senders take the `PENDING` rows with `next_attempt_at <= now()`. |
| `notification_preferences` | The channels that a member wants for each notification type. | Primary key `(recipient_id, type)`. |
| `push_subscriptions` | The Web Push endpoint and keys of one browser. | The service deletes a row when the Web Push service returns 404 or 410. |
| `upcoming_assignments` | Local copy of future assignments. | Updated from the events of [section 2.6](#26-references-between-databases). The reminders job reads it. No call to the Scheduling service is necessary. |
| `reminders_sent` | The guard of the shift reminders job `shift-reminders` (CS-6). | Primary key `(shift_id, employee_id)`. The job sends a reminder only when its insert creates the row and its fencing token is not lower than `max_token`. |
| `job_fences`, `job_runs` | The fence and the run log of the shift reminders job. | Same columns as in `trade_db`. |

### 3.5 Analytics service

| Entity | Purpose | Key columns and rules |
|---|---|---|
| `shift_facts` | One row per published shift. | Updated from events. `day` is the local day of `starts_at` in the time zone of the location. `schedule_id` and `published_at` support M-01 and M-02. A row is final after `starts_at`. |
| `slot_facts` | One row per opening of a slot. | Supports the metric "time to fill" ([analytics model](09-analytics-model.md), M-05). `SchedulePublished` opens one row per open slot. `ShiftChanged` with a higher capacity opens new rows, and with a lower capacity deletes the newest open rows. `AssignmentCreated` and `ShiftClaimed` close the oldest open row of the shift (`assignment_id`, `filled_at`, `fill_source`). `AssignmentCancelled` sets `released_at` on the row of the cancelled assignment and opens a new row. A trade moves assignments and fills no slot. |
| `coverage_daily`, `coverage_weekly` | Rollups of required and filled slots per location and local day, or per location and schedule week. | The stream updates the row of the local day of each changed shift, also for future days, and the matching weekly row. The stream does not change `fencing_token`. The `analytics-rollup` job recomputes the previous local day and its week with the fence of CS-6. Weekly rows are the sum of the daily rows. |
| `trade_facts` | One row per trade request. | Updated from `trade.events.v1`. `accepted_at` is the time of `TradeAccepted`. `decided_at` is the time of `TradeApproved`, `TradeRejected` or `TradeFailed` of a request with `accepted_at`. `decided_by_role` is the role of the member who decided, from `member_facts`. |
| `override_daily` | Manager assignments and trade approvals, and the overrides among them, per location, local day and operation. | Updated from `AssignmentCreated` with the source `MANAGER` and from `TradeApproved`. An override is `overridden = true` or an approval with an override. Supports the override rate of M-13. |
| `location_watermarks` | The freshness of the data of each location. | API-12 returns `as_of` as `asOf`. `last_rollup_date` is the last local day that the rollup job recomputed ([section 8](#8-batching)). |
| `location_replica` | Time zones for local day boundaries. | Updated from `LocationChanged`. |
| `invitation_facts` | One row per invitation. | Updated from `MemberInvited` and `MemberJoined` (with `invitationId`, [section 9](#9-streaming)). `user_id` is the pseudonymous ID of the member who joined. An invitation without `joined_at` 7 days after `invited_at` counts as expired. No email. Supports M-15 and the onboarding funnel. |
| `member_facts` | One row per member with the key dates of the onboarding. | Pseudonymous ID only (the Cognito `sub`). Updated from `MemberJoined`, `MembershipChanged` and `MemberDeactivated` (role, locations, dates), and from `AssignmentCreated` and `ShiftClaimed` (`first_assignment_at`). The daily query of the gateway access logs writes `last_active_date` ([section 8](#8-batching)). Supports M-15, M-16 and the onboarding funnel. |
| `member_activity_weekly` | Active members and all `ACTIVE` members per organization, location, role and ISO week. | Aggregate without member IDs. The rollup job writes the row of a week after each daily log query, because `last_active_date` keeps only the last day. Supports M-16. |
| `claim_attempt_daily` | Count of claim attempts per UTC day and outcome. | Global table without `org_id`. `outcome` is the label of the counter `claim_attempts_total` ([monitoring model](10-monitoring-alerting-model.md), O-03). Filled by the daily copy from CloudWatch ([analytics model](09-analytics-model.md), M-06, M-07). |
| `rule_check_daily` | Count of labor rule checks per UTC day, rule and result. | Global table without `org_id`. Filled by the daily copy of the counter `rule_checks_total{rule,result}` (violation rate of M-13). |
| `notification_daily` | Count of notifications per UTC day, type, channel and outcome. | Global table without `org_id`. Filled by the daily copy of the counters `notification_deliveries_total{channel,type,outcome}` and `notifications_read_total{channel,type}` (outcome `READ`) ([analytics model](09-analytics-model.md), M-14). |
| `job_fences`, `job_runs` | The fence and the run log of the rollup job `analytics-rollup` (CS-6). | Same columns as in `trade_db`. |

**Database users of `analytics_db`.** The stream and API-12 use the service user. The `analytics-rollup` job uses the job database user, because it reads the rows of all organizations ([architecture](02-architecture.md), section 7.2). The product dashboards (Amazon QuickSight, [deployment model](08-deployment-model.md)) use the read-only user `analytics_reporting`. This user reads the rows of all organizations. It has `SELECT` only on the fact and aggregate tables without member IDs: `shift_facts`, `slot_facts`, `trade_facts`, `override_daily`, `coverage_daily`, `coverage_weekly`, `location_watermarks`, `member_activity_weekly`, `claim_attempt_daily`, `rule_check_daily` and `notification_daily`, and on the view `onboarding_weekly`. It has no access to the person-level tables `member_facts` and `invitation_facts`. The aggregate view `onboarding_weekly` counts the onboarding steps (M-15, Funnel 3) per organization, role and week of the invitation from these two tables. It runs with the rights of its owner and shows no member ID.

### 3.6 Shared technical tables

These tables have the same columns in each database that has them. The ER diagrams leave them out.

| Table | Columns | Purpose |
|---|---|---|
| `outbox` | `id` (uuid, the `eventId`, UUID v7, time ordered), `aggregate_id`, `event_type`, `payload` (jsonb, the full envelope with `orgId`, `locationId` and `traceparent`), `created_at`, `published_at` | Events and commands that wait for the relay ([concurrency patterns](04-concurrency.md), CS-5). The relay reads rows in the order of `id`, maps `event_type` to the topic and takes the record key from the envelope. |
| `processed_events` | `event_id` (PK), `processed_at` (default `now()`) | Deduplication of consumed events and commands. |
| `audit_log` | `id`, `org_id`, `actor_id`, `action`, `target_type`, `target_id`, `reason`, `details` (jsonb: old and new values, `violations[]`, role, locations and positions of an invitation, invitation ID, `effectiveAt`, schedule `version`), `trace_id`, `occurred_at`. Primary key `(id, occurred_at)`. | Append-only security record (REQ-SEC-003). `details` holds the extra audit data of [SRS](01-srs.md), section 3.3.2.1. The database user of the service has `INSERT` and `SELECT` only. |

The table shows which database has each shared table. It also shows the job tables, because three databases have them with the same columns. The ER diagrams show the job tables.

| Database | `outbox` (producer) | `processed_events` (consumer) | `audit_log` (audit events) | `job_fences`, `job_runs` (leader job) |
|---|---|---|---|---|
| `organization_db` | Yes | No | Yes | No |
| `scheduling_db` | Yes | Yes | Yes | No |
| `trade_db` | Yes | Yes | Yes | Yes (`trade-expiry`) |
| `notification_db` | No | Yes | No | Yes (`shift-reminders`) |
| `analytics_db` | No | Yes | No | Yes (`analytics-rollup`) |

### 3.7 Tables per database

| Database | Tables in the ER diagram | Shared tables of section 3.6 | Total |
|---|---|---|---|
| `organization_db` | 11 | 2 (`audit_log`, `outbox`) | 13 |
| `scheduling_db` | 9 | 3 (`audit_log`, `outbox`, `processed_events`) | 12 |
| `trade_db` | 5 | 3 (`audit_log`, `outbox`, `processed_events`) | 8 |
| `notification_db` | 9 | 1 (`processed_events`) | 10 |
| `analytics_db` | 16 | 1 (`processed_events`) | 17 |
| **Total** | **50** | **10** | **60** |

The 50 tables of the ER diagrams have 43 different names: `idempotency_records`, `job_fences` and `job_runs` are in three databases each, and `location_replica` is in two.

## 4. Indexes, constraints and partitions

| Table | Index or constraint | Reason |
|---|---|---|
| `assignments` | `CONSTRAINT assignment_no_overlap EXCLUDE USING gist (employee_id WITH =, period WITH &&) WHERE (status = 'ACTIVE') DEFERRABLE INITIALLY IMMEDIATE` | Last defense against overlap (extension `btree_gist`). Only the trade pivot of CS-3 sets it to `DEFERRED` ([concurrency patterns](04-concurrency.md), CS-3). |
| `assignments` | `(shift_id) WHERE status = 'ACTIVE'` | Count and list of active assignments of a shift |
| `assignments` | `(employee_id, period)` GiST | Weekly view of an employee that also shows `CANCELLED` assignments. The index of the constraint covers only `ACTIVE` rows. |
| `assignments` | `(trade_lock) WHERE trade_lock IS NOT NULL` | `ReleaseTradeLocks` finds the locked rows of a trade request (CS-3) |
| `shifts` | `(schedule_id, starts_at)` | Schedule view in time order |
| `shifts` | `CONSTRAINT shift_capacity_check CHECK (assigned_count BETWEEN 0 AND capacity)` | Capacity invariant as a database rule (CS-1) |
| `schedules` | `UNIQUE (location_id, week_start)` | One schedule per location and week |
| `employee_weeks` | `PRIMARY KEY (org_id, employee_id, week_start)` | The lock object of CS-1 |
| `labor_policies` | `UNIQUE NULLS NOT DISTINCT (org_id, location_id)` | One default per organization and at most one override per location (PostgreSQL 15 or later) |
| `trade_requests` | `(expires_at) WHERE status IN ('PENDING_PEER','PENDING_MANAGER')` | The trade expiry job reads the due requests of all organizations in `expires_at` order (CS-6) |
| `trade_requests` | `(requester_id)`, `(target_employee_id)` | "My requests" and "requests for me" lists |
| `deliveries` | `PRIMARY KEY (event_id, recipient_id, channel)` | The unique key of CS-5: no duplicate send |
| `deliveries` | `(next_attempt_at) WHERE status = 'PENDING'` | The channel senders take the due rows (CS-5) |
| `notifications` | `UNIQUE (source_event_id, recipient_id)` | One message per event and member |
| `notifications` | `(recipient_id, created_at DESC)` | Notification list of a member |
| `recipients` | GIN `(location_ids)`, GIN `(position_ids)` | The members of a location and the qualified colleagues for an open cover |
| `upcoming_assignments` | `(starts_at)` | The reminders job reads the assignments that start in the next 12 h |
| `reminders_sent` | `PRIMARY KEY (shift_id, employee_id)` | One reminder per shift and employee (CS-6) |
| `job_runs` | `FOREIGN KEY (job) REFERENCES job_fences (job)` | Each run belongs to a fenced job (CS-6) |
| `coverage_daily` | `PRIMARY KEY (location_id, day)` | The conflict target of the fenced rollup write (CS-6) |
| `outbox` | `outbox_unpublished ON outbox (id) WHERE published_at IS NULL` | The relay scans only unpublished rows |
| `invitations` | `UNIQUE (token_hash)` | Lookup at acceptance |
| `memberships` | `(org_id, status)` | Member lists |
| Tenant list queries | Indexes for the lists of one organization start with `org_id`, for example `memberships (org_id, status)` | Row-level security adds `org_id = …` to each query |
| Tenant tables | `ENABLE ROW LEVEL SECURITY` and the policy `tenant_isolation` of [architecture](02-architecture.md), section 7.2 | Second line of defense (REQ-SEC-002) |

**Tenant key and row-level security.** Every table of sections 2 and 3.6 has `org_id` and the policy `tenant_isolation`, except the tables in the list below. `organizations` uses `id` as its tenant key. Each `org_id` column has the default `current_setting('app.org_id')::uuid`. Thus an insert that does not name `org_id`, for example in CS-5 and CS-6, takes the tenant of its transaction. A consumer sets the tenant from the `orgId` of the envelope. The rollup job sets it for each location.

- **Technical tables:** `outbox`, `processed_events`, `idempotency_records`, `job_fences`, `job_runs` and `reminders_sent` have no `org_id`, as in the DDL of [concurrency patterns](04-concurrency.md). No API lists their rows. The relay reads `outbox` for all organizations, a consumer reads `processed_events` by `event_id`, and a request reads `idempotency_records` only with the `user_id` of its caller.
- **Global tables:** `claim_attempt_daily`, `rule_check_daily` and `notification_daily` hold totals of all organizations and no tenant data, so they have no `org_id`.

Workers that read the rows of many organizations in one statement use the separate job database user ([architecture](02-architecture.md), section 7.2). These workers are the trade expiry job, the shift reminders job, the rollup job and the channel senders of CS-5.

Partitions:

| Table | Partitioning | Reason |
|---|---|---|
| `audit_log` | Range by `occurred_at`, one partition per month. Primary key `(id, occurred_at)`. | The retention job drops a whole partition after 1 year, as the owner of the table. The database user of the service never needs `DELETE`. |
| `notifications`, `deliveries` | None. A daily job deletes the old rows (90 days and 30 days) in batches of 10 000 rows. | The unique key `(event_id, recipient_id, channel)` must cover all rows, so that a redelivered event cannot send twice (CS-5). A unique key of a partitioned table must contain the partition column. |
| `trade_request_transitions` | None. A batched `DELETE` removes the rows together with their trade request. | The table grows slowly. |
| `outbox` | None. Daily `DELETE` of published rows older than 7 days. | The table stays small. |
| `shifts`, `assignments` | None in v1 | A normal organization has far fewer than 10 million rows. The team can partition by `starts_at` later. |

On a partitioned table, the primary key includes the partition column.

## 5. Data classification and retention policy

### 5.1 Data classes

| Class | Definition | Examples | Protection |
|---|---|---|---|
| **D1 Personal data** | Data that identifies a person | `memberships.display_name`, `memberships.email`, `recipients.email`, `invitations.email`, `push_subscriptions`, the Cognito user (email), the events of `organization.events.v1` and its dead-letter topic (member email) | Encrypted at rest (KMS) and in transit. Never in logs. Access only by the owner service. Deleted or anonymized on request. |
| **D2 Business data** | Tenant data that the organization creates | `organizations`, `locations`, `positions`, `labor_policies`, the other columns of `memberships` and `recipients`, `membership_locations`, `membership_positions`, `invitation_locations`, `invitation_positions`, `schedules`, `shifts`, `assignments`, `employee_weeks`, the replicas of Organization data, `trade_requests`, `notifications`, `notification_preferences`, `upcoming_assignments` | Tenant isolation (row-level security). Encrypted at rest and in transit. |
| **D3 Security records** | Records that prove who did what | `audit_log`, `trade_request_transitions` | Append only. Encrypted. Longer retention. |
| **D4 Secrets and credentials** | Keys that give access | Database credentials, signing key of `X-Principal`, VAPID private key, `invitations.token_hash` | AWS Secrets Manager. Never in Git, images or logs. Rotation. |
| **D5 Operational data** | Technical data that supports a process | `outbox`, `processed_events`, `idempotency_records`, `job_fences`, `job_runs`, `reminders_sent`, `deliveries`, Redis keys, Kafka topics other than `organization.events.v1` | Short retention. No business fact only here. |
| **D6 Derived data** | Data that the system computes from D2 and from counters | `shift_facts`, `slot_facts`, `trade_facts`, `override_daily`, `coverage_daily`, `coverage_weekly`, `location_watermarks`, `invitation_facts` and `member_facts` (pseudonymous personal data), `member_activity_weekly`, `claim_attempt_daily`, `rule_check_daily`, `notification_daily` | Rebuildable from events within the 7-day Kafka retention. Older rows are final and come back only from the backup of `analytics_db`. Contains IDs, not names or emails. `analytics_reporting` cannot read `member_facts` and `invitation_facts`. |
| **D7 Telemetry** | Logs, metrics and traces | CloudWatch Logs (with the access logs of the Edge Gateway), CloudWatch metrics, X-Ray traces | IDs only. No D1 data. Short retention: logs and traces 30 days. Metrics 15 months. |

### 5.2 Retention policy

| Data | Class | Retention | Action at the end | Source of the rule |
|---|---|---|---|---|
| `memberships` (personal columns) and `recipients` of an active member | D1 | While the membership is `ACTIVE` | None | Purpose limitation |
| `memberships` (personal columns) of a deactivated member, and the Cognito user | D1 | 1 year after `deactivated_at` | Anonymize: set `display_name` to `Former member`, clear `email`. The Organization service deletes the disabled Cognito user (`AdminDeleteUser`). | [SRS](01-srs.md), section 3.4 |
| `organizations`, `locations`, `positions`, `labor_policies`, `memberships` (other columns), `membership_locations`, `membership_positions` | D2 | While the organization exists | Delete with the organization | — |
| `recipients` of a deactivated member | D1, D2 | Until the last notification of the member is deleted (90 days) | At the `MemberDeactivated` event: clear `email`, set `status` to `DEACTIVATED`. After 90 days: delete the row. | Data minimization |
| `push_subscriptions`, `notification_preferences`, `upcoming_assignments` of a deactivated member | D1, D2 | Deleted at the `MemberDeactivated` event | Delete rows | Data minimization |
| `push_subscriptions` of an active member | D1 | Until the Web Push service returns 404 or 410 for the endpoint | Delete the row | [Architecture](02-architecture.md), section 5.5 |
| `invitations`, `invitation_locations`, `invitation_positions` | D1, D2, D4 | 7 days in `PENDING`, then `EXPIRED`. Rows in `ACCEPTED` or `EXPIRED` are deleted 30 days after `expires_at`. | Delete rows | [SRS](01-srs.md), section 3.4 (7 days). Team decision (deletion after 30 days). |
| Replicas of Organization data (`member_replica`, `location_replica`, `position_replica`, `labor_policy_replica`) | D2 | Lifetime of the source row | Update or delete at the event of the source | Data minimization |
| `schedules`, `shifts`, `assignments`, `employee_weeks` | D2 | 2 years after `starts_at` (`employee_weeks`: after `week_start`) | Delete (after the analytics facts exist) | Team decision. Longer than payroll disputes in the target market need. |
| `upcoming_assignments` | D2 | Until `starts_at` | Daily cleanup | Team decision |
| `trade_requests` and their `trade_request_transitions` | D2, D3 | 2 years after the final status | Batched `DELETE` of the transitions together with the parent row (10 000 rows per statement) | Team decision |
| `notifications` | D2 | 90 days | Daily batched `DELETE` | Team decision |
| `deliveries` | D5 | 30 days | Daily batched `DELETE` | Team decision |
| `audit_log` | D3 | 1 year | Drop the monthly partition | REQ-SEC-003 |
| `idempotency_records` (`organization_db`, `scheduling_db`, `trade_db`) | D5 | 24 h | Daily cleanup | REQ-REL-002 |
| Published `outbox` rows | D5 | 7 days | Daily cleanup | [Architecture](02-architecture.md), section 7.5 |
| `processed_events` | D5 | 30 days | Daily cleanup | [Architecture](02-architecture.md), section 7.5 |
| `reminders_sent`, `job_runs` | D5 | 30 days after `sent_at` or `started_at` | Daily cleanup | Team decision |
| `job_fences` | D5 | One row per job, kept | None | — |
| Kafka event and command topics other than `organization.events.v1` | D5 | 7 days | Broker retention | [Architecture](02-architecture.md), section 7.5 |
| `organization.events.v1` | D1 | 7 days | Broker retention | [Architecture](02-architecture.md), section 7.5 |
| Kafka dead-letter topics | D5 (D1 for `organization.events.v1.dlq`) | 14 days | Broker retention | [Architecture](02-architecture.md), section 7.5 |
| Redis keys | D5 | 30 s to 1 day (see TTL per key) | Key expiry | [Architecture](02-architecture.md), section 7.4 |
| `shift_facts`, `slot_facts`, `trade_facts` | D6 | 3 years | Delete | Team decision. Longer than D2, because analytics shows trends. |
| `coverage_daily`, `coverage_weekly`, `override_daily`, `member_activity_weekly`, `claim_attempt_daily`, `rule_check_daily`, `notification_daily` | D6 | 3 years | Delete | Same |
| `invitation_facts` | D6 (pseudonymous personal data) | 3 years after `invited_at` | Delete | Same |
| `member_facts` | D6 (pseudonymous personal data) | 3 years after `deactivated_at` | Delete the row | Team decision. Data minimization. |
| `location_watermarks` | D6 | While the organization exists | Delete with the organization | — |
| Application logs and traces | D7 | 30 days | CloudWatch retention setting | [SRS](01-srs.md), section 3.4 (logs). Team decision (traces). |
| CloudWatch metrics | D7 | 15 months | Automatic | Fixed by Amazon CloudWatch |
| RDS automated backups in `eu-central-1` and their cross-Region replica in `eu-west-1` | D1 to D6 | 7 days in both Regions (point-in-time recovery) | Automatic expiry | [Deployment model](08-deployment-model.md), section 9.2 |
| Organization after contract end | D1, D2, D4 to D6 (D3 kept) | Export for 30 days, then deletion of all rows except `audit_log`. The audit records stay until their monthly partition is dropped 1 year after `occurred_at` (REQ-SEC-003). Backups expire 7 days after the deletion. | Delete | Team decision |

Deletion on request: support runs an operator runbook within 30 days ([SRS](01-srs.md), section 3.4). If the membership is `ACTIVE`, the runbook first deactivates the member (API-03). Then it removes `display_name` and `email` from `memberships`, removes `email` from `recipients`, deletes the `invitations` rows of the email and the `push_subscriptions` of the member, and deletes the Cognito user (`AdminDeleteUser`). It keeps the shift history without personal data. `analytics_db` keeps only the pseudonymous ID of the member in `member_facts` and `invitation_facts`, and never a name or an email. Copies in `organization.events.v1` and its dead-letter topic expire after 7 and 14 days. A backup can still hold the personal data for up to 7 days.

## 6. Consistency

The model follows the [architecture](02-architecture.md), section 7.3. This section adds the reason for each choice and the data that each choice covers.

| Rule | Data | Model | Reason |
|---|---|---|---|
| C-1 | `shifts.assigned_count`, `assignments`, `employee_weeks` | Strong (ACID). One local transaction in `scheduling_db`. | The product must not double book (REQ-REL-001). |
| C-2 | `schedules`, `shifts` edits | Strong with optimistic locking (`version`) | Two managers must not overwrite each other silently (CS-2). |
| C-3 | `trade_requests.status` | Strong inside `trade_db`. Conditional update on the expected status. | One state machine, one writer. |
| C-4 | Trade across `trade_db` and `scheduling_db` | Eventual. Saga with trade locks and compensation. | No distributed transaction (CS-3). |
| C-5 | Replicas, notifications, analytics | Eventual. Normal lag under 5 s. | Services stay independent. `asOf` shows the age. |
| C-6 | A write and its event | Atomic through the outbox | The event exists if and only if the change exists. |
| C-7 | Reads after a write in the SPA | Read-your-writes from the write response | The user sees the own change at once. |

**CAP trade-off.** During a network partition, the system prefers consistency for writes in `scheduling_db` (the write fails with 503) and availability for reads of replicas and read models (they serve older data with `asOf`). This is a CP choice for the invariants and an AP choice for the derived views.

**Isolation level.** Writes use `READ COMMITTED` with explicit row locks (`SELECT … FOR UPDATE`) in a fixed lock order. The lock on the employee-week row is the primary guard against overlap. The exclusion constraint `assignment_no_overlap` is the last defense against a code path that does not take this lock ([concurrency patterns](04-concurrency.md), CS-1).

## 7. Consensus

The system does not implement a consensus algorithm. It uses managed components that do. The table shows where agreement between nodes happens and what the effect is for Shift Happens.

| Component | Consensus mechanism | What it protects | Effect on the design |
|---|---|---|---|
| Amazon RDS Multi-AZ | Synchronous replication to a standby in another Availability Zone. The service commits only after the standby has the log. | A committed claim survives the loss of one zone. RPO is 0 for committed data. | A failover takes 60 to 120 s. Reads and writes of the service fail with 503 during this time, because the standby cannot serve reads ([resiliency model](06-resiliency-model.md)). |
| Amazon MSK | Partition leader and followers. A record is committed when all in-sync replicas have it. `acks=all` and `min.insync.replicas=2`. The controller quorum uses KRaft, a Raft-based protocol. | An event that the relay marked as published is not lost when one broker fails. | With 3 brokers, the cluster tolerates the loss of one broker for writes. With 2 brokers lost, producers get errors and the outbox holds the events. |
| Amazon ElastiCache for Redis | Primary and replica per shard. Asynchronous replication with automatic failover. | Nothing critical. | A failover can lose the last writes. The design assumes this: Redis holds only rebuildable data ([architecture](02-architecture.md), section 7.4). |
| Kubernetes (Amazon EKS) | The control plane stores state in etcd, a Raft-based store. A Lease object gives a leader. | Exactly one runner for background jobs and for the outbox relay (CS-6). | A Lease can expire in a pause. The job holder must also check its fencing token in the database before each effect. |
| Amazon Cognito | Managed by AWS | Sign-in and tokens | No design choice for the team. |

Leader election for jobs uses two layers. The Lease picks a leader, and `max_token` in `job_fences` of the database of the job rejects a leader that lost its Lease but still runs. A stale leader cannot write, because its token is lower than `max_token` ([concurrency patterns](04-concurrency.md), CS-6). `job_runs` only logs the runs.

## 8. Batching

| Place | Batch | Size and interval | Reason |
|---|---|---|---|
| Outbox relay → Kafka | Read unpublished rows and send them together | At most 500 rows every 200 ms | Fewer round trips. Order stays by `id`. |
| Kafka producer | The client groups records per partition | `linger.ms` 5, `batch.size` 64 KiB, compression `lz4` | Higher throughput at low delay |
| Kafka consumer | One poll returns up to 200 records. The service processes each event in its own database transaction, with `SET LOCAL app.org_id` from the envelope ([architecture](02-architecture.md), sections 6.4 and 7.2). | `max.poll.records` 200 | Fewer round trips to the brokers. The consumer commits the Kafka offset only up to the last record that is done. A failed record does not roll back the others. It follows the retry and dead-letter rule of the [resiliency model](06-resiliency-model.md), section 5.1, alone. |
| Notification fan-out | One event creates many notifications | The transaction of the event inserts up to 200 `notifications` rows in one statement, then the `deliveries` rows (CS-5) | The publication of a schedule is the largest burst (CS-5) |
| Web Push and email | Send in groups per channel | Up to 50 concurrent sends per replica, with the circuit breaker per channel | Do not exceed the limits of SES and the push services |
| Analytics rollup (batch job `analytics-rollup`) | Recompute the previous local day for each location | Hourly job. It processes each location where the local time is 02:00 or later and `location_watermarks.last_rollup_date` is earlier than the previous local day. Then it sets `last_rollup_date`. | A full recompute is simple and repeatable. It repairs late or missed events of the previous local day. A skipped hour, for example at a DST change, is caught up at the next run. |
| Analytics daily copy (part of `analytics-rollup`) | Copy the daily totals of the counters `claim_attempts_total`, `rule_checks_total`, `notification_deliveries_total` and `notifications_read_total` from Amazon CloudWatch (`GetMetricData`) into `claim_attempt_daily`, `rule_check_daily` and `notification_daily`. Run one CloudWatch Logs Insights query on the access logs of the Edge Gateway, write `member_facts.last_active_date`, then write the row of the ISO week in `member_activity_weekly`. | At the first run after 01:00 UTC, for the previous UTC day | An upsert per UTC day, so a second run writes the same values. No metric label carries an organization or member ID. |
| Retention cleanup (batch job) | Delete expired rows | Daily at 03:30 UTC. Up to 10 000 rows per statement, or drop an `audit_log` partition. | Short transactions. No long locks. |
| Backup | RDS automated snapshot and transaction logs. RDS cross-Region automated backups replication copies both to `eu-west-1`. | Daily snapshot, logs every 5 min. 7 days retention in both Regions. | Point-in-time recovery (RPO 5 min). After a Region failure, the target RPO is 15 min (replication delay of the transaction logs, not tested in v1). |

A batch never crosses the tenant boundary inside one statement without the job database user, because row-level security applies to the normal user. Batching of events applies only to the consumer poll and to the reads of the outbox relay. Each event keeps its own transaction.

## 9. Streaming

| Stream | Source | Processing | Target |
|---|---|---|---|
| Domain events | Outbox of the Organization, Scheduling and Trade services | Kafka topics `organization.events.v1`, `scheduling.events.v1`, `trade.events.v1` with the key `orgId` or `locationId`. The key keeps the order inside one location. | Consumers of the rows below |
| Replicas | `organization.events.v1` | Each consumer applies the events to its replica tables. `MemberJoined` and `MembershipChanged` carry the role, the location IDs and the position IDs of the member. A replica that is restored from a backup sets the offset of its consumer group to the restore time (Kafka offset by timestamp) and reads the stream again. The backup and the topic both keep 7 days, so the events after the restore point are still in the topic. | `member_replica`, `location_replica`, `recipients` and others |
| Notifications | All event topics | The Notification service maps an event to messages, writes `notifications` and `deliveries`, and sends them | WebSocket, Web Push, email |
| Coverage read model | `scheduling.events.v1`, `trade.events.v1` | For each event, the Analytics service updates `shift_facts`, `slot_facts`, `trade_facts`, `override_daily` and `location_watermarks` (stream processing). It also updates the `coverage_daily` row of the local day of each changed shift, also for future days, and the matching `coverage_weekly` row. The `analytics-rollup` job recomputes the previous local day (batch processing, [section 8](#8-batching)). | `analytics_db` |
| Member and invitation facts | `organization.events.v1`: `MemberInvited`, `MemberJoined`, `MembershipChanged`, `MemberDeactivated`, `LocationChanged` | The Analytics service upserts `invitation_facts`, `member_facts` and `location_replica` per event | `analytics_db` |
| Commands | `trade.commands.v1` | The Trade service orchestrates the saga. The Scheduling service executes `ExecuteTrade` and `ReleaseTradeLocks`. | `scheduling_db` |
| Poison messages | Any consumer | After 5 failed attempts, the message goes to `<topic>.dlq` and raises an alert | Operators |

**Replay.** A consumer can replay the last 7 days from Kafka. The analytics read model uses this to repair errors that are older than the previous local day ([architecture](02-architecture.md), section 5.6). D6 rows older than 7 days are final, because a shift cannot change after its start. The Analytics service never reads `scheduling_db`, `trade_db` or `notification_db`. A full restore of `analytics_db` uses its own RDS backup plus a Kafka replay of the last 7 days.

**Ordering and duplicates.** Kafka keeps the order inside a partition. Delivery is at-least-once, so every consumer is idempotent through `processed_events` or a unique key. An event that arrives out of order across two topics is safe, because each handler is an upsert on the aggregate ID and checks the aggregate `version` or `occurredAt`.

**Schema evolution.** An event payload changes only by adding optional fields ([architecture](02-architecture.md#66-event-envelope), section 6.6). A consumer ignores the fields that it does not know. The read models of this document use these payload fields. Where the examples of the [architecture](02-architecture.md) and the [concurrency patterns](04-concurrency.md) do not show a field, the field is an additive change under the same rule:

- `SchedulePublished` carries `shifts[]` with `shiftId`, `positionId`, `startsAt`, `endsAt`, `capacity` and `assignedCount`. `ShiftChanged` carries the new `startsAt`, `endsAt`, `positionId` and `capacity`.
- `MemberJoined` and `MembershipChanged` carry the role, `locationIds` and `positionIds` of the member. `MemberJoined` also carries the email and the `invitationId`.

## 10. Related documents

| Document | Content |
|---|---|
| [Architecture](02-architecture.md) | Ownership of data, Kafka topics, Redis keys |
| [Concurrency patterns](04-concurrency.md) | Locks, optimistic locking, saga, idempotency, jobs, and the DDL that this model follows |
| [Resiliency model](06-resiliency-model.md) | Failures of RDS, MSK and Redis |
| [Security model](07-security-model.md) | Protection of D1 and D4 data, and access to D6 data (QuickSight) |
| [Deployment model](08-deployment-model.md) | RDS backups in two Regions, QuickSight access to `analytics_db` |
| [Analytics model](09-analytics-model.md) | Metrics built from the D6 data |
| [Monitoring and alerting model](10-monitoring-alerting-model.md) | Counters and their labels, for example the claim outcomes of O-03 |
| [SRS](01-srs.md) | Requirements and compliance rules |
