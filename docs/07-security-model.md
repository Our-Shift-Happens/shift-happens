# Shift Happens security model

| Item | Value |
|---|---|
| Deliverable | 9. Security model |
| Version | 1.1 |
| Date | 2026-11-30 |
| Authors | Shift Happens team, Faculty of Applied Mathematics and Informatics, Ivan Franko National University of Lviv |
| Related documents | [SRS](01-srs.md), section 3.3.2 · [Architecture](02-architecture.md), section 8 · [Data model](05-data-model.md), section 5 |

**Revision history**

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-11-14 | Shift Happens team | First release for deliverable 9. |
| 1.1 | 2026-11-30 | Shift Happens team | Review fixes: register sorted by risk with a rank and monotonic levels, the 10 most critical threats taken from the register order, assets renamed AS-1 to AS-7, API-01 roles as in the SRS, T-18 control from CS-3, T-11 rated with the shared Redis AUTH token, AWS WAF on the Cognito user pool, egress and `/internal/**` controls, QuickSight access, corrected DFDs and STRIDE letters. |

## Contents

1. [Summary](#1-summary)
1. [Scope, assets and trust boundaries](#2-scope-assets-and-trust-boundaries)
1. [Method](#3-method)
1. [Flow 1: sign-in and API request](#4-flow-1-sign-in-and-api-request)
1. [Flow 2: shift swap with manager approval](#5-flow-2-shift-swap-with-manager-approval)
1. [Flow 3: invitation and member deactivation](#6-flow-3-invitation-and-member-deactivation)
1. [Threat register and risk ranking](#7-threat-register-and-risk-ranking)
1. [Mitigation plan for the 10 most critical threats](#8-mitigation-plan-for-the-10-most-critical-threats)
1. [Decisions that the architecture left open](#9-decisions-that-the-architecture-left-open)
1. [Security verification](#10-security-verification)
1. [Related documents](#11-related-documents)

## 1. Summary

This document is the threat model of Shift Happens. It analyzes 3 main flows of the product with STRIDE, lists 29 threats, ranks them by risk, and gives a mitigation plan for the 10 most critical ones. The [SRS](01-srs.md) defines the identity and access management. The [architecture](02-architecture.md), section 8, shows where the controls are. This document checks if these controls are enough.

Main results:

- The register has 29 threats: 3 critical, 20 high, 5 medium and 1 low. The critical threats (risk 15 or more) are credential stuffing, phishing or theft of an admin password (T-03), the theft of tokens through cross-site scripting (T-01) and access to data of another tenant (T-07).
- The 10 most critical threats need a mitigation action. For 7 of them (T-07, T-08, T-13, T-14, T-19, T-23 and T-27), the controls are already in the design, and the plan adds a verification step. 3 need a new control: T-03 and T-01 get new controls in addition to the existing ones, and T-21 needs a fully new control.
- Two open decisions of the architecture are closed here. The in-memory token stays in v1 with a strict Content Security Policy ([section 9.1](#91-in-memory-token-or-backend-for-frontend)). The service mesh with mTLS is a planned control for the first release after the production launch ([section 9.2](#92-service-mesh-and-mtls)).

## 2. Scope, assets and trust boundaries

### 2.1 Assets

The asset IDs start with `AS-`. They are not the alert IDs (A-nn) of the [monitoring model](10-monitoring-alerting-model.md).

| ID | Asset | Why it matters | Data class ([data model](05-data-model.md)) |
|---|---|---|---|
| AS-1 | Identity of a member (account, tokens, MFA) | Control of an account gives the role of the member | D1 (Cognito user and email), D4 (tokens and keys) |
| AS-2 | Personal data of members (name, email, push endpoint) | Privacy and legal duty (GDPR principles) | D1. D6 for the pseudonymous member ID in `analytics_db`. |
| AS-3 | Schedules, assignments and trade requests | Business data of the tenant. The integrity of assignments is the main promise of the product. | D2 |
| AS-4 | Tenant isolation | A leak between organizations is the worst failure of a SaaS | D2 |
| AS-5 | Audit log | Proof of who did what | D3 |
| AS-6 | Secrets and keys (`X-Principal` key, database credentials, VAPID key, Redis AUTH token, CloudFront origin header secret) | Control of a key gives control of a trust boundary | D4 |
| AS-7 | Availability of the API | Employees need the schedule at all hours | — |

### 2.2 Trust boundaries

| ID | Boundary | Outside | Inside |
|---|---|---|---|
| TB-1 | Internet to AWS edge | Browsers of members and attackers | CloudFront, AWS WAF on CloudFront, and a regional AWS WAF web ACL on the Cognito user pool |
| TB-2 | Edge to cluster | CloudFront, ALB (accepts only traffic from CloudFront: managed prefix list and secret origin header) | Edge Gateway in the EKS cluster |
| TB-3 | Gateway to services | The Edge Gateway (trusted by the signed `X-Principal`) | Domain services |
| TB-4 | Cluster to data | Services, and Amazon QuickSight (read only, `analytics_db`) | RDS (one database user per service, and the read-only user `analytics_reporting`), MSK (IAM role per service), ElastiCache (one shared AUTH token in v1) |
| TB-5 | Cluster to external services | The Edge Gateway (Cognito JWKS), the Organization service (Cognito admin API, SES) and the Notification service (SES, Web Push). Only these 3 workloads have internet egress: port 443 through the NAT gateway. Their egress NetworkPolicy blocks the private and link-local ranges, except their own data stores and the VPC endpoints. | Amazon Cognito, SES and the Web Push service of the browser vendor (outside our control) |

**Access to analytics data.** The product team reads the derived data (class D6) in Amazon QuickSight dashboards. QuickSight users sign in through AWS IAM Identity Center with MFA. QuickSight reads `analytics_db` through a VPC connection with the read-only database user `analytics_reporting`. This user can read only the fact and aggregate tables without member IDs. It cannot read the person-level tables `member_facts` and `invitation_facts`. The analytics data has no names or emails. It keeps only a pseudonymous ID of a member. The Analytics service reads the Edge Gateway access logs with a CloudWatch Logs Insights query. Its IAM role allows `logs:StartQuery` and `logs:GetQueryResults` on the gateway log group only ([analytics model](09-analytics-model.md), [deployment model](08-deployment-model.md)).

### 2.3 Attackers

| Attacker | Capability | Goal |
|---|---|---|
| External attacker without an account | Internet access, automated tools | Account takeover, denial of service, data theft |
| Malicious member | A valid account (EMPLOYEE) in one organization | Read or change data of another organization, claim a manager role, cheat on trades |
| Malicious manager or admin | A valid MANAGER or ADMIN account | Abuse overrides, hide actions, leak personal data |
| Former member | A token or knowledge from the time of the membership | Keep access after deactivation |
| Supply chain attacker | Control of a dependency or a build step | Run code in the cluster |

Out of scope for v1: a malicious AWS employee, a fault of the browser vendor push service, and physical attacks.

## 3. Method

The team used STRIDE on a data flow diagram (DFD) of each flow:

| Letter | Threat | Violated property |
|---|---|---|
| S | Spoofing | Authentication |
| T | Tampering | Integrity |
| R | Repudiation | Non-repudiation |
| I | Information disclosure | Confidentiality |
| D | Denial of service | Availability |
| E | Elevation of privilege | Authorization |

The method has these steps:

1. Draw the DFD with the trust boundaries.
1. Apply STRIDE to each element and to each data flow that crosses a boundary.
1. Record each threat with an ID.
1. Rate the likelihood (L, 1 to 5) and the impact (I, 1 to 5). Risk = L × I.
1. Select a mitigation.

The team selected the 3 flows that carry the most risk. Flow 1 handles identity. Flow 2 handles the core business invariant and the trust between two employees. Flow 3 handles the join and leave of members.

## 4. Flow 1: sign-in and API request

### 4.1 Description

A member signs in through Amazon Cognito (Authorization Code with PKCE), gets an access token, and calls the API through CloudFront, the ALB and the Edge Gateway. The gateway validates the token and reads the membership context from Redis. On a cache miss, it gets the context from the internal API of the Organization service. Then it adds the signed `X-Principal` header and routes the request to a service. This flow is the base of all other flows.

### 4.2 Data flow diagram

```mermaid
flowchart LR
  user(["Member<br/>browser"])
  subgraph tb1["TB-1 Internet to edge"]
    cf["CloudFront + WAF"]
  end
  subgraph tb2["Cluster (TB-2, TB-3)"]
    gw["Edge Gateway"]
    org["Organization service"]
    svc["Domain service"]
  end
  cognito["Amazon Cognito<br/>(external, TB-5)"]
  redis[("Redis<br/>membership cache")]
  db[("Service database")]

  user -- "1 Authorize request + PKCE challenge" --> cognito
  cognito -- "2 Code, then tokens" --> user
  user -- "3 API request + Bearer token" --> cf
  cf -- "4 Forward (TLS)" --> gw
  gw -- "5 JWKS (cached)" --> cognito
  gw -- "6 Membership context" --> redis
  gw -- "6a GET /internal/v1/principals/{sub} (cache miss)" --> org
  gw -- "7 Request + signed X-Principal" --> svc
  svc -- "8 SQL with tenant setting" --> db
```

### 4.3 STRIDE analysis

| Element or flow | STRIDE | Threat | ID |
|---|---|---|---|
| Browser, token storage (steps 2 and 3) | S, I | An attacker runs JavaScript in the SPA (XSS or a bad dependency) and reads the refresh token in `sessionStorage` or the access token in memory. The attacker acts as the member. | T-01 |
| Authorize request (step 1) | S, T | An attacker steals the authorization code (a malicious redirect URI or a code injection). | T-02 |
| Sign-in (Cognito) | S | Credential stuffing, phishing or a stolen password of an ADMIN. | T-03 |
| Token validation at the gateway (step 5) | S | The gateway accepts a token of another issuer, another app client, an ID token as an access token, or an expired token. | T-04 |
| Gateway to service (step 7) | S, E | A client or an attacker inside the network sends a forged `X-Principal` header, or calls a pod directly and skips the gateway. | T-05 |
| Gateway, signing key | S, E | The key that signs `X-Principal` leaks. The attacker creates any identity. | T-06 |
| Service, resource access (step 8) | E, I | A member changes an ID in the path (for example another `shiftId`) and reads or changes a resource of another organization (broken object level authorization). | T-07 |
| Service, endpoint access | E | An EMPLOYEE calls a manager endpoint, or sends `role` in a request body (mass assignment). | T-08 |
| CloudFront, gateway (steps 3 and 4) | D | A flood of requests or WebSocket connections uses all capacity. | T-09 |
| Gateway, service, logs | I | Error bodies or logs show stack traces, SQL text, tokens or email addresses. | T-10 |
| Redis (step 6) | T, E | A compromised pod that has the shared Redis AUTH token, or an attacker who reaches Redis, writes a membership entry with a higher role or another `orgId`. | T-11 |
| Organization internal API (step 6a) | S, I | A pod other than the gateway calls `GET /internal/v1/principals/{sub}` and reads the membership context of any user. | T-05 |
| Whole flow | R | A user denies an action. The logs have no stable actor. | T-12 |

## 5. Flow 2: shift swap with manager approval

### 5.1 Description

Olena (EMPLOYEE) wants to swap her Saturday shift with Taras (EMPLOYEE). She creates a trade request (API-09), and the Trade service places a trade lock on her assignment through the internal API of the Scheduling service. Taras accepts (API-10). The Trade service validates the trade and locks his assignment. Iryna (MANAGER) approves (API-11). The Trade service pre-validates the trade and sends the command `ExecuteTrade`. The Scheduling service checks the labor rules again and moves both assignments in one pivot transaction ([concurrency patterns](04-concurrency.md#6-cs-3-swap-across-services), CS-3). The Notification service informs all parties. This flow changes the core business data and involves three roles and three services.

### 5.2 Data flow diagram

```mermaid
flowchart LR
  emp(["Employee<br/>Olena"])
  peer(["Employee<br/>Taras"])
  mgr(["Manager<br/>Iryna"])
  gw["Edge Gateway"]
  subgraph cluster["Cluster, TB-3 and TB-4"]
    trd["Trade service"]
    sch["Scheduling service"]
    ntf["Notification service"]
    kafka[["Kafka"]]
  end
  trddb[("trade_db")]
  schdb[("scheduling_db")]
  push["Web Push service<br/>(external, TB-5)"]

  emp -- "1 POST /trade-requests" --> gw
  peer -- "3 POST accept" --> gw
  mgr -- "5 POST decision" --> gw
  gw -- "2, 4, 6 forward + X-Principal" --> trd
  trd -- "state" --> trddb
  trd -- "2a, 4a, 6a verify, lock, validate (REST)" --> sch
  trd -- "7 ExecuteTrade (command)" --> kafka
  kafka -- "ExecuteTrade" --> sch
  sch -- "pivot transaction" --> schdb
  sch -- "TradeExecuted" --> kafka
  kafka -- "TradeExecuted" --> trd
  kafka -- "events" --> ntf
  ntf -- "8 push message to stored endpoint" --> push
```

### 5.3 STRIDE analysis

| Element or flow | STRIDE | Threat | ID |
|---|---|---|---|
| API-09 request (step 1) | E, T | Olena offers an assignment that is not hers, or that belongs to another organization (by a changed ID). | T-13 |
| API-10 request (step 3) | S, E | A member accepts a trade request that is addressed to another employee, or accepts twice. | T-14 |
| API-11 request (step 5) | E | An EMPLOYEE or a MANAGER of another location sends a decision. | T-15 |
| API-11, labor rule override | R, E | A manager overrides a labor rule without a reason, or denies the override. | T-16 |
| Retry of API-09 | T, I | An attacker replays a captured request, or reuses an `Idempotency-Key` of another user to read a stored response. | T-17 |
| Kafka commands (step 7) | T, S | A forged `ExecuteTrade` command executes a trade that no manager approved. | T-18 |
| Scheduling pivot transaction | T | A race between two trades on one assignment creates two trades for the same slot. | T-19 |
| Trade state in the database | T | A direct update changes the status (needs database access). | T-20 |
| Notification to the Web Push service (step 8) | S, I | A member stores a push endpoint that points to an internal address. The service calls it (server-side request forgery, SSRF). | T-21 |
| Notification texts | I | A notification shows data to a person who must not see it (a colleague of another location). | T-22 |
| Trade request message (step 1, notifications) | S | A member puts a phishing link in the `message` of a trade request (up to 500 characters). The notification shows the text to a colleague from the trusted domain. | T-26 |

## 6. Flow 3: invitation and member deactivation

### 6.1 Description

An ADMIN or a MANAGER invites a new member (API-01). A MANAGER can invite only the role `EMPLOYEE`, and only to the own locations. The Organization service creates an invitation with a random token and sends it by email through Amazon SES. The invited person opens the link, signs in and accepts (API-02). The Organization service reads the verified email of the user from Cognito and compares it with the invited email. Later, an ADMIN with MFA deactivates the member (API-03): the service sets the status, disables the user and signs the user out in Cognito, and publishes `MemberDeactivated`. The Edge Gateway consumes the event and deletes the cached membership context. This is the joiner and leaver path of the identity lifecycle.

### 6.2 Data flow diagram

```mermaid
flowchart LR
  mgr(["Manager<br/>Iryna"])
  admin(["Admin<br/>Andrii"])
  guest(["Invited person"])
  gw["Edge Gateway"]
  org["Organization service"]
  orgdb[("organization_db")]
  ses["Amazon SES<br/>(external, TB-5)"]
  cognito["Amazon Cognito<br/>(external, TB-5)"]
  kafka[["Kafka"]]
  redis[("Redis cache")]

  mgr -- "1 POST invitation" --> gw
  gw -- "2 forward + X-Principal" --> org
  org -- "3 store token hash" --> orgdb
  org -- "4 email with link" --> ses
  ses -- "5 email" --> guest
  guest -- "6 POST accept + token" --> gw
  gw -- "7 forward + X-Principal" --> org
  org -- "8 AdminGetUser (email, email_verified)" --> cognito
  admin -- "9 POST deactivate (MFA)" --> gw
  gw -- "10 forward + X-Principal" --> org
  org -- "11 set DEACTIVATED" --> orgdb
  org -- "12 AdminDisableUser, AdminUserGlobalSignOut" --> cognito
  org -- "13 MemberDeactivated (outbox)" --> kafka
  kafka -- "14 MemberDeactivated" --> gw
  gw -- "15 delete principal:{sub}" --> redis
```

### 6.3 STRIDE analysis

| Element or flow | STRIDE | Threat | ID |
|---|---|---|---|
| Invitation token (steps 4 to 8) | S, I | An attacker reads or guesses the token (an email forwarded, a log, a weak token) and joins the organization with the invited role. | T-23 |
| API-01 (steps 1 and 2) | E | A MANAGER invites an ADMIN, or an ADMIN of another organization invites into this organization. | T-24 |
| API-01 | D | A flood of invitations uses the email quota and damages the sender reputation of the SES domain. | T-25 |
| Invitation email (steps 4 and 5) | S | An attacker puts a phishing link in text that the invitation email shows from the trusted domain, for example the name of the organization or of the location. | T-26 |
| API-03 and Cognito admin calls (steps 9 to 15) | E, D | A deactivated member keeps access until the cache and the token expire. If the Cognito calls (step 12) fail, the refresh token (30 days) and the Cognito account stay active until the retry job succeeds. The status check of the gateway still blocks the API within 60 s. | T-27 |
| API-03 | R | An admin deactivates a member and the audit record is missing or can change. | T-28 |
| `MemberDeactivated` event (steps 13 and 14) | T | A forged event on `organization.events.v1` deactivates or changes the role of any member in the replicas. | T-18 |

## 7. Threat register and risk ranking

The register keeps one row for each distinct threat. Threats that two flows share appear once. Category is the union of the STRIDE letters of the threat in the flow tables. T-29 (supply chain) has no element in the DFDs and applies to all flows.

L is the likelihood and I is the impact (1 to 5). Risk = L × I. A risk of 15 to 25 is critical, 8 to 14 is high, 5 to 7 is medium, and 1 to 4 is low. This scale is for security threats. The [resiliency model](06-resiliency-model.md#41-how-to-read-the-workbook) uses a different scale for failure modes.

The rows are in the order of risk (highest first), then of impact (highest first), then of ID. Rank is the position in this order. The register has 29 threats: 3 critical, 20 high, 5 medium and 1 low.

| Rank | ID | Threat | Category | Flow | Asset | L | I | Risk | Existing controls | Level |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | T-03 | Credential stuffing, phishing, or theft of an admin password | S | 1 | AS-1 | 4 | 4 | 16 | Cognito, MFA for ADMIN, rate limits | Critical |
| 2 | T-01 | Token theft through XSS or a malicious dependency | S, I | 1 | AS-1 | 3 | 5 | 15 | Access token in memory, 15 min lifetime, refresh token rotation | Critical |
| 3 | T-07 | Cross-tenant or cross-user access through a changed object ID (BOLA) | E, I | 1 | AS-4 | 3 | 5 | 15 | `org_id` filter, row-level security, 404 for foreign objects | Critical |
| 4 | T-08 | Privilege escalation: an EMPLOYEE uses a manager function or sets `role` | E | 1 | AS-3 | 3 | 4 | 12 | Role check in each service, DTO validation | High |
| 5 | T-13 | A trade request for an assignment that is not the requester's | E, T | 2 | AS-3 | 3 | 4 | 12 | Verify assignment through the internal API | High |
| 6 | T-14 | Acceptance of a trade request by the wrong person | S, E | 2 | AS-3 | 3 | 4 | 12 | Target check from `X-Principal` | High |
| 7 | T-19 | A race creates two trades for one assignment | T | 2 | AS-3 | 3 | 4 | 12 | Trade locks, exclusion constraint, pivot transaction | High |
| 8 | T-21 | SSRF through a stored push endpoint | S, I | 2 | AS-6, AS-2 | 3 | 4 | 12 | None yet | High |
| 9 | T-23 | Invitation token theft or guessing | S, I | 3 | AS-1 | 3 | 4 | 12 | Random token, hash stored, 7-day expiry, one-time use (409 `INVITATION_ALREADY_USED`), verified email match (403 `INVITATION_EMAIL_MISMATCH`) | High |
| 10 | T-27 | Access of a deactivated member until the cache and the token expire | E, D | 3 | AS-1, AS-4 | 3 | 4 | 12 | Status check at the gateway, 60 s cache TTL, Cognito disable and sign-out with retry | High |
| 11 | T-09 | Denial of service by request or WebSocket flood | D | 1 | AS-7 | 4 | 3 | 12 | WAF IP limit, ALB only from the CloudFront prefix list, token buckets, load shedding | High |
| 12 | T-04 | Acceptance of an invalid token (wrong issuer, client or type) | S | 1 | AS-1 | 2 | 5 | 10 | JWKS validation, `iss`, `exp`, `client_id`, `token_use` | High |
| 13 | T-05 | Bypass of the Edge Gateway or a forged `X-Principal` | S, E, I | 1 | AS-1, AS-4 | 2 | 5 | 10 | Signed header, NetworkPolicy, gateway deletes client header, gateway never routes `/internal/**` | High |
| 14 | T-18 | A forged event or command on Kafka | T, S | 2, 3 | AS-3, AS-4 | 2 | 5 | 10 | MSK IAM access control (only the Trade service writes to `trade.commands.v1`), TLS, trade lock check in the pivot (CS-3) | High |
| 15 | T-24 | An invitation with a higher role than the inviter has | E | 3 | AS-1 | 2 | 5 | 10 | Role and location scope check in the Organization service (REQ-FUNC-001), email match on accept (REQ-FUNC-002) | High |
| 16 | T-29 | Malicious dependency or build step (supply chain) | T, E | All | AS-6 | 2 | 5 | 10 | Lock file, image scan | High |
| 17 | T-10 | Sensitive data in logs or error bodies | I | 1 | AS-2 | 3 | 3 | 9 | Problem details, log rules (REQ-OBS-001) | High |
| 18 | T-16 | An unexplained override of a labor rule | R, E | 2 | AS-5 | 3 | 3 | 9 | Reason required, audit log | High |
| 19 | T-25 | Invitation flood and loss of the SES reputation | D | 3 | AS-7 | 3 | 3 | 9 | 20 per hour per user, 200 per day per organization | High |
| 20 | T-02 | Theft of the authorization code | S, T | 1 | AS-1 | 2 | 4 | 8 | PKCE S256, exact redirect URI | High |
| 21 | T-11 | Manipulation of the membership cache in Redis | T, E | 1 | AS-4 | 2 | 4 | 8 | TLS, shared AUTH token, security group that allows all nodes | High |
| 22 | T-15 | A decision of a person without the right to decide | E | 2 | AS-3 | 2 | 4 | 8 | Manager of the location required | High |
| 23 | T-28 | Missing or changed audit record of a deactivation | R | 3 | AS-5 | 2 | 4 | 8 | Append-only audit log | High |
| 24 | T-12 | A user denies an action | R | 1 | AS-5 | 2 | 3 | 6 | `traceId`, audit log | Medium |
| 25 | T-17 | Replay or key collision of an idempotent request | T, I | 2 | AS-3 | 2 | 3 | 6 | Key scope per user, fingerprint | Medium |
| 26 | T-22 | A notification shows data to a wrong person | I | 2 | AS-2 | 2 | 3 | 6 | Recipients from the event payload (requester, target, affected employees) or from the local `recipients` replica, filtered by location, position and status (eventual consistency) | Medium |
| 27 | T-26 | Phishing through user text in emails and notifications | S | 2, 3 | AS-1 | 2 | 3 | 6 | None yet | Medium |
| 28 | T-06 | Leak of the `X-Principal` signing key | S, E | 1 | AS-6 | 1 | 5 | 5 | Secrets Manager, KMS | Medium |
| 29 | T-20 | Direct change of the trade status in the database | T | 2 | AS-3 | 1 | 4 | 4 | Database user per service, security groups | Low |

## 8. Mitigation plan for the 10 most critical threats

The 10 most critical threats are the first 10 rows of the register ([section 7](#7-threat-register-and-risk-ranking)): the 3 critical threats and the 7 high threats with risk 12 and impact 4. The Type column has 3 values:

- **Existing and verification.** The controls are already in the design. The plan adds a verification step.
- **Existing and new.** The plan adds new controls to the existing ones.
- **New.** The threat has no control yet.

### 8.1 The 10 most critical threats

| Rank | Threat | Risk | Mitigation | Type | Priority | Owner | Verification | Residual risk |
|---|---|---|---|---|---|---|---|---|
| 1 | T-03 Credential stuffing, phishing, stolen admin password | 16 | 1. TOTP MFA for every ADMIN, and a prompt for MANAGER (REQ-SEC-001). 2. Cognito advanced security: compromised credentials check and adaptive authentication. 3. Cognito password policy of at least 12 characters and lockout with a growing delay. 4. Rate limit of sign-in by Cognito. New: a regional AWS WAF web ACL on the Cognito user pool with a rate rule per IP address on the sign-in and token endpoints. 5. Alert on many failed sign-ins ([monitoring model](10-monitoring-alerting-model.md), alert A-12). | Existing and new | P1 | Organization service owner | Test: API-03 without MFA gives 403 `MFA_REQUIRED`. Inspection of the user pool settings and of the web ACL association. | Medium. Phishing of a TOTP code is possible. WebAuthn is a later option. |
| 2 | T-01 Token theft through XSS or a malicious dependency | 15 | 1. Strict Content Security Policy: `script-src 'self'`, no `unsafe-inline`, `object-src 'none'`, `frame-ancestors 'none'`. 2. Angular template sanitization, no `bypassSecurityTrust*` calls without a review. 3. Subresource Integrity and a lock file for all assets. 4. Access token 15 min, refresh token rotation, sign-out revokes the token. 5. Refresh token binding to a sign-in session, revoke on a reuse signal. | Existing and new | P1 | SPA owner | CSP test in CI (a header check). Static analysis rule for `bypassSecurityTrust*`. Penetration test with an injected script. | Medium. See [section 9.1](#91-in-memory-token-or-backend-for-frontend). |
| 3 | T-07 Cross-tenant access (BOLA) | 15 | 1. Take `orgId` only from the signed `X-Principal`. 2. `org_id` in every query and row-level security as defense in depth. 3. Return 404 for foreign objects. 4. Authorization at the object level in each service, not only at the gateway. 5. A cross-tenant test suite that calls all operations with the token of another organization. | Existing and verification | P1 | All service owners | Automated cross-tenant test for API-01 to API-12 (REQ-SEC-002). A test that disables the application filter and still gets 0 rows. | Low |
| 4 | T-08 Privilege escalation, `role` in a request body | 12 | 1. Each service checks the role and the location scope of each operation from the signed `X-Principal` (role-permission matrix of the [SRS](01-srs.md#3321-identity-and-access-management)). 2. The request schemas forbid unknown properties (`additionalProperties: false`). Thus a client cannot add `role` or `orgId` to a body. 3. Only API-01 and the membership change take a role from the body. The Organization service checks it against the role of the caller (403 `ROLE_NOT_ALLOWED`). 4. A role matrix test calls each operation with each role. | Existing and verification | P2 | All service owners | Role matrix test for API-01 to API-12 and the other operations. A body with an extra `role` property gives 400 `VALIDATION_FAILED`. | Low |
| 5 | T-13 Trade request for an assignment of another person | 12 | 1. The Trade service takes the requester and `orgId` only from `X-Principal`. 2. API-09 verifies the offered assignment through the internal API of the Scheduling service: owner, status, location and position. 3. The trade lock update has the condition "owner = requester". Another owner gives 403 `NOT_RESOURCE_OWNER`. An assignment of another organization gives 404 `RESOURCE_NOT_FOUND` ([concurrency patterns](04-concurrency.md#6-cs-3-swap-across-services), CS-3). 4. An object ownership test for API-09. | Existing and verification | P2 | Trade service owner | Test: API-09 with the assignment of a colleague gives 403 `NOT_RESOURCE_OWNER`. API-09 with an assignment of another organization gives 404 `RESOURCE_NOT_FOUND`. | Low |
| 6 | T-14 Acceptance of a trade request by the wrong person | 12 | 1. API-10 takes the caller from `X-Principal`. For a SWAP or a COVER with a target, only the target can accept (403 `NOT_TRADE_TARGET`). 2. For an open COVER, the Scheduling service validates the position and the qualification of the caller (422 `POSITION_NOT_QUALIFIED`). 3. A conditional update on the status `PENDING_PEER` lets only one acceptance win. A second acceptance gets 409 `TRADE_NOT_PENDING` (CS-3). 4. An object ownership test for API-10. | Existing and verification | P2 | Trade service owner | Test: API-10 by a member who is not the target gives 403 `NOT_TRADE_TARGET`. A second API-10 gives 409 `TRADE_NOT_PENDING`. | Low |
| 7 | T-19 Two trades for one assignment (race) | 12 | 1. The trade lock is a conditional update. A second trade request on a locked assignment gets 409 `ASSIGNMENT_LOCKED`. 2. The pivot locks both assignments (`SELECT ... FOR UPDATE`). It moves an assignment only when its trade lock equals the `tradeRequestId` of the command. 3. The exclusion constraint `assignment_no_overlap` stops two overlapping assignments of one employee. 4. A concurrency test of two trade requests on one assignment ([concurrency patterns](04-concurrency.md#6-cs-3-swap-across-services), CS-3). | Existing and verification | P2 | Scheduling service owner | Concurrency test: two API-09 requests for one assignment at the same time. One gets 201, and the other gets 409 `ASSIGNMENT_LOCKED`. | Low |
| 8 | T-21 SSRF through a Web Push endpoint | 12 | 1. Accept only `https` endpoints on an allowlist of known push service domains (`fcm.googleapis.com`, `*.push.apple.com`, `*.push.services.mozilla.com`, `*.notify.windows.com`). 2. On the push call path, resolve the host and reject private, link-local and metadata addresses (including `169.254.169.254`) before each call and each redirect. 3. Egress NetworkPolicy: the Notification service can open connections on port 443 to public addresses through the NAT gateway. Inside the VPC, it can connect only to its RDS instance, MSK, ElastiCache and the VPC endpoints. The policy blocks all other private and link-local ranges. 4. Require IMDSv2 with a hop limit of 1 on the nodes, so that a pod cannot read the instance metadata. | New | P1 | Notification service owner | Unit tests with internal URLs, redirects and DNS names that resolve to private addresses. A test pod with the egress policy of the Notification service cannot connect to `169.254.169.254` or to another private address. | Low |
| 9 | T-23 Invitation token theft or guessing | 12 | 1. The token is a random value of 43 base64url characters. 2. The database keeps only the SHA-256 hash of the token. The service finds the invitation by the hash. 3. The link carries the token in the URL fragment, so the token does not reach the access logs. The `MemberInvited` event has no token. 4. The invitation expires after 7 days and works one time (409 `INVITATION_ALREADY_USED`). 5. On API-02, the Organization service reads `email` and `email_verified` with `AdminGetUser` for the `sub`. It accepts only a verified email that is equal to the invited email (REQ-FUNC-002, 403 `INVITATION_EMAIL_MISMATCH`). | Existing and verification | P2 | Organization service owner | Test: a second API-02 with the same token gives 409 `INVITATION_ALREADY_USED`. API-02 by another email gives 403 `INVITATION_EMAIL_MISMATCH`. Log review: no token in the logs. | Low. A person with access to the invited mailbox can still join. |
| 10 | T-27 Access after deactivation | 12 | 1. Set the status `DEACTIVATED` before any other step. 2. Call `AdminDisableUser` and `AdminUserGlobalSignOut`, and retry every 60 s on failure. 3. The Edge Gateway consumes `MemberDeactivated` and deletes the cache entry. 4. For an urgent case, an operator deletes the Redis key. 5. The Edge Gateway reads `status` from the membership context (Redis cache, TTL 60 s) and rejects `DEACTIVATED` with 401 `AUTHENTICATION_REQUIRED` ([architecture](02-architecture.md#51-edge-gateway), section 5.1). | Existing and verification | P2 | Organization service owner | Test: deactivate, then call the API within 60 s and after. The time of the first 401 is at most 60 s. | Low. A window of at most 60 s stays. |

### 8.2 Other high threats

The next 6 rows of the register (ranks 11 to 16) also get mitigation actions. The 5 threats with risk 10 have impact 5: each of them can break identity, tenant isolation, the integrity of assignments or the whole cluster.

| Rank | Threat | Risk | Mitigation | Type | Priority | Owner | Verification | Residual risk |
|---|---|---|---|---|---|---|---|---|
| 11 | T-09 Denial of service by request or WebSocket flood | 12 | 1. AWS WAF on CloudFront: managed rule groups and a rate rule of 2000 requests per 5 min per IP address. 2. The ALB accepts traffic only from CloudFront. Its security group allows only the CloudFront origin-facing managed prefix list. A listener rule requires a secret origin header that CloudFront adds. Secrets Manager keeps the header value and rotates it. 3. Token buckets per user and policy at the gateway, and load shedding ([resiliency model](06-resiliency-model.md#54-load-shedding)). 4. A rate limit per user for the WebSocket upgrade. | Existing and new | P3 | Platform owner and Edge Gateway owner | Load test with a request flood and a WebSocket upgrade flood. The ALB rejects a request without the origin header. | Medium. A distributed flood from many IP addresses can still use capacity. |
| 12 | T-04 Acceptance of an invalid token | 10 | 1. Validate signature, `iss`, `exp`, `client_id` and `token_use = access` in one shared library. 2. Allow only the algorithm RS256 of the JWKS. 3. Cache the JWKS and refresh it on an unknown `kid`, with a limit of one refresh per minute. 4. Unit tests with tokens of a wrong issuer, wrong client, ID token, `alg: none`, and an expired token. | Existing and verification | P1 | Edge Gateway owner | Unit and contract tests (REQ-SEC-001 criteria) | Low |
| 13 | T-05 Bypass of the gateway, forged `X-Principal` | 10 | 1. NetworkPolicy: default deny. Only the `edge-gateway` pods can connect to the service ports. The `trade-service` pods can also connect to the `scheduling-service` port. 2. ES256 signature, `aud` per service, 30 s lifetime. 3. The gateway deletes the client header and never routes `/internal/**`. 4. Planned: mTLS and an authorization policy for each path ([section 9.2](#92-service-mesh-and-mtls)). | Existing and new | P1 | Platform owner | Test: a request with a forged header gets 401. A test pod in another namespace cannot connect to a service. | Low after mTLS |
| 14 | T-18 Forged event or command on Kafka | 10 | 1. MSK IAM access control: each service writes only to its own topics and reads only the topics it consumes. Only the IAM role of the Trade service can write to `trade.commands.v1`. 2. TLS in transit. 3. Consumers validate the envelope against a schema and check that `orgId` exists. 4. The pivot moves an assignment only when its trade lock equals the `tradeRequestId` of the command ([concurrency patterns](04-concurrency.md#6-cs-3-swap-across-services), CS-3). Otherwise the pivot fails, and the Scheduling service emits `TradeExecutionFailed` with the reason `ASSIGNMENT_LOCKED`. Only the Trade service places trade locks, through the internal API ([section 9.2](#92-service-mesh-and-mtls)). The Scheduling service never reads the trade status. 5. Audit of IAM policy changes. | Existing and new | P1 | Platform owner and each producer | IAM policy review. Test: a service without the right cannot publish to a foreign topic. Test: an `ExecuteTrade` for assignments without a matching trade lock gives `TradeExecutionFailed` with the reason `ASSIGNMENT_LOCKED`. | Low |
| 15 | T-24 Invitation with a higher role | 10 | 1. An ADMIN can invite any role to any location. A MANAGER can invite only the role `EMPLOYEE`, and only to the own locations (REQ-FUNC-001). The Organization service does the check from the signed `X-Principal`. It rejects another role with 403 `ROLE_NOT_ALLOWED` and another location with 403 `LOCATION_SCOPE_DENIED`. 2. Audit record of each invitation. 3. API-02 accepts only a verified email that is equal to the invited email (`AdminGetUser`, see T-23). | Existing and verification | P2 | Organization service owner | Test: a MANAGER who invites a MANAGER or an ADMIN gets 403 `ROLE_NOT_ALLOWED`. An invitation to a location outside the scope gets 403 `LOCATION_SCOPE_DENIED`. A token used by another email gets 403 `INVITATION_EMAIL_MISMATCH`. | Low |
| 16 | T-29 Supply chain (dependency, build, image) | 10 | 1. `npm ci` with a lock file. 2. Dependabot for npm and GitHub Actions. 3. Pin GitHub Actions to commit SHAs, also in the existing `docs.yml` workflow. 4. Amazon ECR image scan on push and immutable tags. 5. Least-privilege IAM role for the deployment, no long-lived keys (OIDC from GitHub to AWS). 6. A software bill of materials (SBOM) for each image. | Existing and new | P2 | Platform owner | CI check for unpinned actions. ECR scan report gate for critical findings. | Medium |

The other high threats (ranks 17 to 23: T-10, T-16, T-25, T-02, T-11, T-15 and T-28) keep their existing controls.

Additional actions from the register (P3, next iteration):

- Use ElastiCache RBAC with one Redis user for each service and key-pattern ACLs. Then only the user of the Edge Gateway can write `principal:*` and `rl:*` keys (T-11).
- Encode all user text in the email and notification templates. Do not turn URLs in user text into links (T-26).

## 9. Decisions that the architecture left open

### 9.1 In-memory token or Backend-for-Frontend

The [architecture](02-architecture.md), section 8.1, promised a comparison.

| Criterion | Tokens in the browser (access token in memory, refresh token in `sessionStorage`) | Backend-for-Frontend with `HttpOnly` cookies |
|---|---|---|
| Theft through XSS | The script can read the tokens | The script cannot read the cookie. It can still send requests while the page is open. |
| CSRF | Not applicable, because the `Authorization` header is set by code | Needs `SameSite` cookies and an anti-CSRF token |
| Components to build and operate | None | A new stateful service (the BFF) with a session store |
| Effect on the architecture | None | An extra hop, and a session store that must be highly available |
| WebSocket | Token in `Sec-WebSocket-Protocol` | A cookie, simpler |
| Effort for the team | Low | Medium to high |

**Decision.** v1 uses the tokens in the browser. The strict CSP, short token life and refresh token rotation reduce the risk of T-01. The threat stays in the register with residual risk Medium. The team revisits the decision when the product has a native client or when a penetration test shows a script injection that the CSP cannot stop.

### 9.2 Service mesh and mTLS

Traffic inside the cluster uses HTTP in v1. The signed `X-Principal` and the NetworkPolicy protect the traffic. They do not hide the data from a compromised node or pod.

A Kubernetes NetworkPolicy filters by pod and port. It cannot filter by HTTP path. Thus 3 controls protect the `/internal/**` endpoints in v1:

1. Only the `trade-service` and `edge-gateway` pods can connect to the `scheduling-service` port. Only the `edge-gateway` pods can connect to the `organization-service` port.
1. The Edge Gateway never routes `/internal/**` paths from the internet.
1. Each request carries the signed `X-Principal`. On an internal call, the Trade service forwards the `X-Principal` of the user. The `/internal/**` endpoints of the Scheduling service accept the audience `trade-service`. The public endpoints accept only `scheduling-service`.

**Decision.** The team adds mTLS with a service mesh (for example Istio ambient mode or Linkerd) in the first release after the production launch. The mesh gives encrypted service-to-service traffic and service identities. It also allows an authorization policy for each path. For example, only the Trade service can call `/internal/**` of the Scheduling service, and only the Edge Gateway can call `/internal/v1/principals/**` of the Organization service. Until then, the 3 controls above stay, and T-05 stays at residual risk Low to Medium.

## 10. Security verification

| Activity | When | What it proves |
|---|---|---|
| Cross-tenant test suite | Each pull request | T-07, REQ-SEC-002 |
| Role matrix, object ownership and invitation tests | Each pull request | T-08, T-13, T-14, T-23, T-24 |
| Concurrency tests of trade requests (CS-3) | Each pull request | T-18, T-19 |
| Token validation unit tests | Each pull request | T-04 |
| Dependency audit (`npm audit`, Dependabot) | Each pull request and daily | T-29 |
| Container image scan (Amazon ECR) | Each build | T-29 |
| Static analysis for `bypassSecurityTrust*` and secrets | Each pull request | T-01, T-06 |
| CSP header test | Each deployment to staging | T-01 |
| NetworkPolicy and forged header test | Each deployment to staging | T-05, T-21 |
| Review of IAM policies, security groups and AWS WAF web ACLs | Each release | T-03, T-09, T-18, T-21 |
| Penetration test or a structured self-test of OWASP API Security Top 10 | Before the first production release | T-01, T-07, T-08 and others |
| Review of this threat model | Each release that changes a flow, and each 6 months | All |

## 11. Related documents

| Document | Content |
|---|---|
| [SRS](01-srs.md) | Roles, permissions, MFA, joiner-mover-leaver, REQ-SEC-001 to 003 |
| [Architecture](02-architecture.md) | Identity flow, `X-Principal`, service-to-service trust, secrets, edge protection |
| [Data model](05-data-model.md) | Data classes and retention |
| [Resiliency model](06-resiliency-model.md) | Failures that also affect security (stale cache, Kafka outage) |
| [Deployment model](08-deployment-model.md) | Network, egress, security groups, IAM, encryption, AWS WAF |
| [Analytics model](09-analytics-model.md) | Product dashboards in Amazon QuickSight, pseudonymous member data |
| [Monitoring and alerting model](10-monitoring-alerting-model.md) | Detection of attacks |
