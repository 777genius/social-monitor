# Social Connections: account onboarding and authorization research

**Status:** research proposal / not approved for implementation.  
**Research consolidated:** 2026-12-06. Repository baseline: `041c367926e2d6138d09048979c6b46a56c3077f`.  
**Priority:** X/Twitter first; future providers through narrow extension points.

This document records the preceding comparative research, product concept, architecture hypotheses, risks, and a bounded evaluation plan. Ratings are qualitative judgments, not measured login success rates. No real accounts were used, no external login was performed, and no candidate dependency was installed. This is not an ADR, rollout authorization, or change to the existing source access policy.

## 1. Problem and desired product experience

Social Monitor should make permitted social-source connections manageable without turning its frontend into a collection of provider-specific login forms. An authorized workspace operator should be able to connect an account, inspect its status, verify access, reconnect when necessary, and disconnect. Connection establishment, authorization health, source acquisition, and the application's own identity must remain separate responsibilities.

The original research considered three approaches:

| Approach | Intended value | Disposition |
| --- | --- | --- |
| Official OAuth / provider authorization | User follows the official provider authorization link, completes provider-owned sign-in and any required verification, returns to Social Monitor with scoped authorization | Preferred public product path |
| Interactive browser | Human-in-the-loop browser interaction without rebuilding provider-specific forms | Generic browser capability research only; use synthetic or expressly permitted environments, not as an alternate X production authorization mechanism |
| Provider-specific programmatic login libraries | Potentially smaller operator-side integration for supported environments | Research references only; no password ingestion, challenge automation, or session acquisition implementation approved |

A normal link to a provider's login page does not grant Social Monitor access to that site's authenticated browser state. The appropriate cross-origin account-connection mechanism is official delegated authorization, not exporting another site's browser credentials. Account ownership alone does not authorize every automated access method.

For the current private X research collector, preserve its existing operator-controlled provisioning boundary. Do not expand it to ordinary user accounts or turn it into a multi-tenant browser-session collection service.

## 2. Current repository evidence and reuse opportunities

| Existing capability | Evidence / implications |
| --- | --- |
| Private X collector | [Provider documentation](../providers/x-twitter.md), [collector README](../../apps/x-collector/README.md), [dependencies](../../apps/x-collector/pyproject.toml): Python, Scweet 5.8.3, gRPC boundary. Preserve collection behavior and the operator-managed account pool. |
| Existing provider credential entity | [SourceCredential](../../libs/monitoring/domain/entities/source-credential.ts): tenant/workspace ownership, provider key, status, secret reference, scopes, expiry, rotation and revocation. Current kinds are oauth2, api_token, bearer_token and app_oauth. |
| Credential CRUD | [REST controller](../../libs/monitoring/interfaces/rest/source-credential.controller.ts): existing create/list/rotate/revoke workflows; reuse them rather than add parallel credential CRUD. |
| Secret storage | [Vault port](../../libs/monitoring/ports/source-credential-vault.port.ts), [Prisma implementation](../../libs/monitoring/adapters/secrets/prisma/prisma-source-credential.vault.ts): encrypted storage using AES-256-GCM. Preserve this single secret owner. |
| Frontend health | [CredentialHealth](../../apps/frontend/features/sources/lib/src/domain/value_objects/credential_health.dart): reuse the existing provider-health vocabulary where appropriate. |
| Acquisition policy | [304](../architecture-memory/304-x-twitter-acquisition-options-2026.md), [359](../architecture-memory/359-x-twitter-scraper-tool-fragility-2026.md): official API or licensed vendor for product use; unofficial web scraping is research-only, browser automation is not a production-safe acquisition path. |
| Manual research capture | [358](../architecture-memory/358-browser-capture-tools-zeeschuimer-4cat-options-2026.md): manual dataset import remains a separate research boundary. |

X account authorization is not the same as Social Monitor login/SSO. The existing Python collector does not become an OAuth API client merely because an OAuth connection exists. An official X acquisition adapter must use the official API and prove its own source contract, quotas, retention rights, spend and capability. The private collector must not receive OAuth credentials intended for another adapter.

## 3. Candidate landscape: X-specific libraries

These are the candidates named during the previous research, retained for comparison and awareness of maintenance risks. Descriptions are at capability level only. Their presence here does not endorse their unofficial authorization mechanisms, warrant license compliance, or establish current live compatibility. Do not select an implementation from README claims alone.

| Candidate | Prior qualitative assessment | Assessment / disposition |
| --- | --- | --- |
| [Twscrape](https://github.com/vladkens/twscrape) | 8/10 for research fit | Python X-specific library with account/session lifecycle concerns; close to the original research question, but unofficial X access is a policy and maintenance risk. Not a product dependency recommendation. |
| [Tweety](https://github.com/mahrtayyab/tweety) | 6.5/10 | Python client; useful reference for representing action-required and failure states; live compatibility unqualified. |
| [The Convocation Twitter Scraper](https://github.com/the-convocation/twitter-scraper) | 6.5/10 | TypeScript X-specific client; compare maintenance and license only if a legitimate permitted use case emerges. |
| [Twifork](https://github.com/PawiX25/twifork) | 6/10 | Fork candidate from earlier research; provenance and ongoing maintenance require re-verification. |
| [TweetKit X](https://github.com/nsozturk/tweetkit-x) | 5/10 | Earlier research candidate; verify project identity and maturity before relying on it. |
| [X Agent SDK](https://github.com/alarok/x-agent-sdk) | 5/10 | Earlier research candidate; verify project identity, authorization model and maturity. |
| [twitter-api-client](https://github.com/trevorhobenshield/twitter-api-client) | 4.5/10 | Python client tied to unofficial interfaces; high compatibility risk. |
| [Twikit](https://github.com/d60/twikit) | 4/10 | Python client; previous research identified authorization compatibility concerns. No verified live result. |
| [Scweet](https://github.com/Altimis/Scweet) | Existing collector dependency, not a new onboarding solution | Retain the existing private collector boundary; do not replace it just to add connection management. |

Prior scores reflect research relevance, not safety, production readiness or measured reliability. Current releases, commits, security advisories and licenses must be rechecked if a permitted future evaluation warrants a dependency review. No operational instructions for extracting, exporting or replaying browser authentication secrets are part of this proposal.

## 4. Browser infrastructure and integration frameworks

Browser runtimes are general-purpose tools. A browser-control capability is not proof of provider authorization or permission to collect data.

| Candidate | Prior research fit | Practical trade-off |
| --- | --- | --- |
| [Playwright](https://github.com/microsoft/playwright) | 9/10 for generic browser automation | Mature API and useful deterministic UI/identity-provider fixture tests; no need for a custom browser engine. |
| [Selenium Docker](https://github.com/SeleniumHQ/docker-selenium) + [noVNC](https://github.com/novnc/noVNC) | 9/10 for generic human-in-the-loop browser evaluation | Mature reference for remote browser UI; additional runtime and security boundary; not approved for capturing real user authentication material. |
| [OpenBrowser](https://github.com/buildingopen/openbrowser) | 8.5/10, provisional earlier candidate | Previously identified as a possible managed browser solution; availability, maturity, functionality and license remain unverified. Do not depend on it before confirming these. |
| [Steel Browser](https://github.com/steel-dev/steel-browser) | 8/10 | Browser infrastructure and SDK; verify what is actually available in the self-hosted edition, including lifecycle and access controls. |
| [Verge Browser](https://github.com/zzzgydi/verge-browser) | 7.5/10 | Smaller self-hosted candidate; documented manual control and persistent workspaces, but operational maturity needs evidence. |
| [Skyvern](https://github.com/Skyvern-AI/skyvern) | 7.5/10 | AI browser automation; larger runtime and dependency footprint than a deterministic connection workflow needs. |
| [Browserless](https://github.com/browserless/browserless) | 7/10 | Browser infrastructure; verify licensing and feature split before treating commercial capabilities as OSS. |
| [Browser Use](https://github.com/browser-use/browser-use) | 7.5/10 in earlier general comparison | AI browser agent; unnecessary for a deterministic OAuth flow. |
| [Postiz](https://github.com/gitroomhq/postiz-app) | Product/UI reference | Provider-oriented social integration UX; no publishing functionality needed here. |
| [Nango](https://github.com/NangoHQ/nango) | OAuth lifecycle reference | Useful integration architecture reference; confirm edition and license. Existing Social Monitor credential infrastructure makes wholesale adoption unlikely to be justified. |

Selenium Docker and Verge public documentation were rechecked during consolidation. OpenBrowser and the other earlier candidates are retained as leads, not newly verified claims. If a browser capability is evaluated, use a synthetic identity provider and fake accounts. Do not expose remote control endpoints, record credentials, collect third-party browser sessions, or bypass provider restrictions.

## 5. Future social networks

The following are research leads, not a provider delivery commitment:

| Provider | Reference | Preferred connection direction |
| --- | --- | --- |
| X | [X API](https://docs.x.com/x-api/overview) | Official delegated authorization and documented read endpoints; gated by budget and source policy |
| Instagram | [Instagrapi](https://github.com/subzeroid/instagrapi) (unofficial comparison only) | Official Meta APIs and permitted account types/scopes |
| Telegram | [Telethon](https://github.com/LonamiWebs/Telethon) | Documented Telegram API and approved use case; existing public-channel provider remains independent |
| Reddit | [PRAW](https://github.com/praw-dev/praw) | Official Reddit OAuth |
| Bluesky | [ATProto](https://github.com/MarshalX/atproto) | Documented AT Protocol authentication/OAuth |
| Mastodon | [Mastodon.py](https://github.com/halcy/Mastodon.py) | Instance-aware OAuth and validated provider endpoints |

There is no verified single library that safely and reliably replaces authorization for all these networks. Prefer provider-native authorization with a shared lifecycle and narrow adapters.

## 6. Proposed UI: Settings / Connected Accounts

Use the current Flutter app and design system. First investigate extending the Sources feature rather than creating a new feature package. The existing frontend scaffold, route composition, typed state and generated client rules apply.

- List connections by provider, display name, workspace, status, last verification and available actions.
- Connect: select an actually enabled provider; explain permissions and open the provider's official consent flow. Email verification and MFA remain in the original provider UI.
- Reconnect: start a new provider authorization attempt when authorization is invalid. Do not replace an existing valid connection until ownership/identity and authorization have been verified.
- Verify: display a sanitized access result, separately from provider quota, network and collection failures.
- Disconnect: disable new access and revoke local authorization; use official provider revocation where supported.
- Never display stored credentials, arbitrary browser state or passwords. Do not add a frontend password form or a credential-export screen.

Show supported methods only. The public frontend must not advertise a research-only method as available. Use stable product wording: Connecting, Action required, Connected, Reconnect required, Temporarily unavailable, Disconnected. Treat account status and transient attempt status as distinct concepts.

## 7. Proposed architecture (not an approved ADR)

Keep **Social Connections** as a product capability in the current monitoring boundary unless evidence justifies a separate bounded context.

```text
Flutter Sources / Connected Accounts
  -> existing authorized API boundary + focused connection use cases
  -> provider connection adapters (official authorization)
  -> existing SourceCredential + SourceCredentialVaultPort
  -> source access policy + authorized provider acquisition adapter

Application identity, collection scheduling, and private X operator provisioning
remain independent owners.
```

### Ownership and extension points

| Concern | Owner / candidate abstraction |
| --- | --- |
| Connection metadata and credential lifecycle | Reuse SourceCredential; add connection identity metadata only if required by verified use cases. A separate SocialConnection aggregate is an option, not a prerequisite. |
| Short-lived authorization attempt | ConnectionAttempt, if persistence is required: one owner, provider, expected identity, expiry and terminal state. Do not make attempts permanent account records. |
| Provider capabilities | Small registry at composition boundary; advertise only implemented and approved methods. |
| Authorization interaction | Provider-specific application port for starting, completing and canceling a supported authorization flow. Do not create a generic workflow engine. |
| Access verification | Narrow provider verification port; normalized result rather than SDK exceptions or raw responses. |
| Revocation | Existing revoke use case with official provider-specific behavior where supported. |
| Secrets | Existing encrypted vault; access through tenant-scoped application authority, never via public secret read endpoint. |
| Acquisition | Existing source provider interfaces and policy. Authorization grants access; it does not grant unlimited scanning or broaden provider entitlement. |

SOLID: segregate provider-specific infrastructure from application lifecycle; depend on inner contracts. Clean Architecture: domain imports no SDK, HTTP, Prisma or NestJS. DRY: reuse existing vault, ownership, audit, refresh and revoke rather than duplicate. DDD: use precise provider/account/attempt terms; add entities and state only where behavior requires them. Module selection belongs to composition; keep the Python/TypeScript boundary and avoid new languages or microservices unless a proven need exists.

A connection attempt may transition from pending to action-required, verified, failed, canceled or expired. A successful attempt may activate a connection only after verifying workspace scope and provider identity. A connected account can require reconnection or be disconnected. A rate limit, network failure or empty result is not an authentication failure. Revocation must prevent future acquisition through that credential; avoid stale completion reactivating a revoked connection.

## 8. Safety, policy and release gates

[X's automation rules](https://help.x.com/en/rules-and-policies/x-automation) explicitly disallow non-API automation and warn of suspension. This was rechecked during consolidation. Existing project policy in documents 304 and 359 is unchanged. Do not interpret ownership of an account as permission to disregard platform rules.

- Prefer official OAuth with read-only scopes; request refresh capability only for a justified background use case. See [X OAuth 2.0](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code).
- No third-party password/OTP collection, credential export, browser-session capture or reuse across users, challenge bypass, anti-bot evasion, or account switching to evade limits.
- Validate provider identity and workspace ownership on connection and replacement; fail closed on mismatch, stale callbacks or revocation.
- Keep secrets and authorization artifacts out of logs, analytics, frontend persistence, screenshots, test fixtures and regular API responses. Use synthetic values in CI.
- Enforce callback integrity, state and PKCE where applicable; do not accept arbitrary return destinations or user-supplied outbound URLs outside the existing policy.
- Separate credential health from quota and provider availability; stop denied or exhausted operations instead of escalating privileges or retrying indefinitely.
- Keep X entitlement, budget, data rights, retention, kill switch and rollback decisions independent of onboarding.
- Security, provider terms and dependency licensing review are prerequisites to production approval.

## 9. Bounded evaluation and implementation proposal

No implementation is included. A follow-up owner-approved PR should choose the smallest permitted vertical slice rather than implement every research option.

| Stage | Deliverable and acceptance evidence |
| --- | --- |
| 1. Revalidate scope | Confirm X official API entitlement, target read use case, pricing and policy; inspect latest existing credential APIs, refresh support and source acquisition contracts. |
| 2. Fixture PoC | Demonstrate official-style redirect, consent, action-required, cancellation, callback validation, expiry and verification against a synthetic identity provider. No live credentials. |
| 3. Architecture review | Reuse existing credential workflows and vault; introduce only missing state/ports. Establish single authority and no duplicate provider account pool. |
| 4. Vertical slice | One permitted X connection method, existing Flutter list/connect/reconnect/disconnect UX, and scoped API adapter if acquisition is included in the approved scope. |
| 5. E2E evidence | Verify successful and canceled connection, stale callback, wrong account, duplicate connection, expiration, revoke, tenant isolation, restart and absence of credential disclosure. Distinguish provider quota and transient errors. |
| 6. Optional infrastructure evaluation | Only if a real permitted product need exists: compare Selenium/noVNC and smaller browser runtimes using fixture-only workloads; measure resource usage, isolation, license, teardown and failure handling. No browser credential transfer. |
| 7. Release decision | Explicit owner review, provider-policy and security review, documented actual test results and controlled rollback. No change to the existing private collector until independently approved. |

Use the repo's existing architecture, generated OpenAPI/client, frontend and source certification gates for any future implementation. No live X trial is necessary for this research-only document. A future live official-API check requires separately approved test account, budget, access rights and retention rules.

## 10. Rough effort and confidence

Previous research estimated **1,450–2,700 new production LOC and 800–1,500 test LOC** for a broader account-management UI and multiple authorization adapters. Those figures are unmeasured, not a commitment, and include functionality that is outside the preferred first slice. Re-estimate after checking the existing OAuth and frontend capabilities; a single adapter plus minimal UI should be materially smaller if reuse is effective. Do not optimize by bypassing the existing architecture or security checks.

| Dimension | Qualitative score (1–10) |
| --- | ---: |
| Modular lifecycle and provider extension design | 9 |
| Fit with existing credential infrastructure | 9 |
| Single-provider first slice complexity | 5 (10 = hardest) |
| Confidence in architecture direction | 8 |
| Confidence in live unofficial X login claims | Unqualified |
| Production readiness | Not evaluated |

Earlier research scored the broader multi-method architecture 9.2/10. That was an architectural preference, not a justification to build every method or an endorsement of unofficial access.

## 11. Decision proposal and open questions

Recommended product direction: provider-native delegated authorization, shared connection UX, existing SourceCredential/Vault, and one provider-first vertical slice. Preserve Scweet as the currently gated private collector without altering its provisioning or access policy. Treat third-party unofficial clients and remote-browser solutions as research references rather than a new production dependency stack.

Open questions:

- Does the official X acquisition budget and policy support the intended monitoring use case?
- Can the existing Sources UI and source credential APIs cover the connection UX with small extensions?
- Is persistent attempt state required for reliable completion across restarts?
- Which exact provider identity fields, verification operation and refresh/revoke semantics are supported?
- Which additional provider, if any, should prove the extension contract after the first slice?

This research is deliberately a proposal, not an implementation mandate. No secrets, dependency changes, production mutations, or active provider tests were performed.

## 12. Reference sources

- [X automation rules](https://help.x.com/en/rules-and-policies/x-automation)
- [X OAuth 2.0 authorization code with PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code)
- [X API pricing](https://docs.x.com/x-api/getting-started/pricing)
- [X API rate limits](https://docs.x.com/x-api/fundamentals/rate-limits)
- Candidate upstream repositories linked in sections 3–5.
- Repository evidence and existing architectural policy linked in section 2.

External projects evolve quickly. Recheck licenses, release history, security posture, permitted functionality and API policy before promoting any candidate. Evidence at consolidation is documentary, not a successful live authentication or acquisition test.

## 13. Owner discussion follow-up: convenience-first X connection idea

Recorded 2026-12-06 as an owner-requested research direction, not an approved implementation decision.

- **Product constraint:** paid X API access is currently ruled out by the owner on cost grounds. The official API remains a technical comparison point, not the requested solution. The existing private Scweet collector remains in place.
- **Desired UX:** an agent should recognize a connection that needs attention, respond to explicit connect/reconnect requests, and let the authorized operator complete sign-in or additional verification in the original provider interface. Avoid building custom provider login and verification forms. The agent should report the actual connection and collection health, not merely whether a browser is signed in.
- **Reuse-first candidate:** Twscrape is an interesting existing Python project for comparative research because it already models X-specific authentication and account/session lifecycle. Twikit is a secondary research reference. Do not rewrite their login internals or assume that either is a supported or reliable production authorization mechanism. Playwright is a mature option for generic browser interaction and controlled fixture testing, not a complete X-specific login library.
- **Important limitation:** Twscrape and Scweet both concern web-session-based access, but that does not establish interoperability. The earlier research did not demonstrate successful real X authorization or compatibility with the pinned Scweet version. The official [node-twitter-api-v2](https://github.com/PLhery/node-twitter-api-v2) library uses OAuth API tokens, not browser cookies, and therefore is not a drop-in solution for the current collector.
- **Account suspension risk:** [Twscrape issue #384](https://github.com/vladkens/twscrape/issues/384) was identified in the preceding research as a user report of account suspensions during automated collection. This is anecdotal evidence, not proof that using Twscrape for login alone causes a ban, nor a measured suspension probability. X's [automation rules](https://help.x.com/en/rules-and-policies/x-automation) warn that non-API automation may result in account suspension. Successful sign-in does not establish that subsequent collection is permitted or reliable. Changing the login library does not remove collection-side risk.
- **Decision boundary:** retain the convenience-first UX as a proposal and Twscrape as a research candidate, not as a selected dependency. Keep the existing operator-controlled Scweet provisioning and access policy unchanged. Do not implement automated credential/session acquisition or transfer from a browser into the collector. If the current access method is unavailable or prohibited, report that limitation rather than attempting to bypass it.

See the companion [agent handoff](social-connections-agent-handoff-20261206.md) for the proposed diagnostic, human-action and verification workflow. The owner can review this idea independently of any future implementation PR. No live account tests, credentials, dependency changes, or rollout changes were made in this follow-up.
