# Agent-assisted social account connection and recovery

**Status:** proposed agent handoff, research only. Companion to [account onboarding research](social-connections-account-onboarding-20261206.md). This is not approval to implement or operate an unofficial login system. X is the first provider. No live login or collector compatibility test has been performed.

## 1. Owner-facing outcome

An operator should be able to tell an agent:

- "Check the X connection for my workspace."
- "Connect my X account."
- "Reconnect this X account; it needs authorization."

The agent should inspect the actual connection state, handle supported recovery without unnecessary questions, and ask the operator to complete any provider-owned sign-in, consent, email verification or MFA. The operator enters sensitive information directly on the official provider site, never in the chat, a custom Social Monitor login form or an agent-readable payload. The agent checks the result and reports whether the authorized source is usable. Do not confuse a logged-in browser with a connected data source.

For the existing private Scweet collector, expired operator-provisioned credentials are a distinct operational issue. The agent may identify the affected connection and notify its authorized operator, but must not autonomously acquire, extract, export, or transfer browser cookies, passwords or authentication material into the collector. Keep the existing provisioning and collection boundary unchanged. Official OAuth authorization is not a drop-in Scweet credential.

## 2. Agent decision rules

Before doing anything, establish provider, workspace, intended account, current connection and the operator's permission to manage it. If the account or permission is ambiguous, request clarification. An explicit connect/reconnect request authorizes that specific supported operation, not general account access or other actions.

| Observed condition | Agent action |
| --- | --- |
| Healthy connection, no explicit reconnect request | Report healthy; leave it unchanged. |
| Supported OAuth refresh available | Use the existing application credential lifecycle; verify the result without inspecting secret values. |
| Official authorization required | Start the supported provider connection flow for the requested account and workspace; provide the official authorization page to the operator. |
| Login, email challenge, MFA or consent required | Hand control to the operator in the official provider UI. Do not ask for passwords or codes in chat or bypass a challenge. |
| Operator cancels or attempt expires | Mark the attempt canceled/expired; keep existing valid connections intact. |
| Provider denies access, quota exhausted, or rate limited | Stop the affected operation and report the reason. Do not switch accounts to circumvent restrictions. |
| Provider unavailable or scan returns no results | Report the separate collection/availability outcome; do not infer the session is expired. |
| Existing private X collector reports authentication failure | Report operator action required and affected account identifier if authorized; do not change provisioning or copy browser secrets. |
| Account mismatch, unknown ownership or workspace mismatch | Fail closed; do not activate the connection. |
| Agent has no supported browser or application access | Report the specific missing capability and the legitimate manual action; do not claim login success. |

A diagnostic trigger (e.g. detecting an expired connection while performing another task) is not permission to autonomously sign in as the user. The agent may check health and use already authorized refresh flows; fresh interactive authorization requires the operator's involvement.

## 3. Human-in-the-loop flow

1. Inspect connection metadata and source health through the existing authorized application API.
2. If refresh is supported and eligible, let the credential lifecycle handle it. If it fails due to invalid authorization, surface reconnect required.
3. For a supported official provider connection, start a short-lived authorization attempt. Bind it to the correct operator, workspace and provider.
4. Open the official provider consent/sign-in page in the user's browser. The user may use the browser's existing signed-in state or their own password manager directly on the provider's site.
5. If a verification step appears, ask the operator to complete it there. Do not read or collect the verification code or password. Resume only after the operator has completed the step.
6. The application completes the documented OAuth callback; the provider adapter verifies the granted identity and scopes. The existing encrypted credential vault owns the resulting authorized OAuth material. The agent only receives sanitized metadata and health results.
7. Perform a bounded, authorized verification through the appropriate documented provider API, subject to access policy, budget and permissions. Do not perform an unapproved live scan or broaden scopes.
8. Report the actual outcome: connected and verified, awaiting user action, reconnect required, denied, unavailable, or canceled. State whether the data-source check was performed and its result.

Never report connected solely because a browser displayed a successful login. If the provider offers no permitted connection flow for the required source, stop and surface that limitation.

## 4. Libraries: what to choose and what not to add

| Candidate | Recommendation |
| --- | --- |
| Existing TypeScript credential stack | First choice for application-side lifecycle. Reuse the existing OAuth refresher, guarded token HTTP client, credential use cases and vault. Do not create a second vault or a second refresh implementation. |
| Playwright | Preferred browser automation/test library if needed for synthetic OAuth/UI fixtures. Supports Chromium, Firefox, WebKit and a visible test browser. Useful for testing handoff, callback and recovery in owned environments. Not a production mechanism for acquiring X browser credentials. |
| Selenium/noVNC | Optional alternative only for an independently justified remote-browser fixture UX. Not needed for normal OAuth links opened in the user's browser. |
| Twscrape, Twikit | Comparative research references, not selected login dependencies. Live behavior and interoperability with Scweet remain unqualified. |
| Scweet 5.8.3 | Existing private collector dependency; leave its interface and provisioning untouched. Not an OAuth client. |
| Skyvern / Browser Use | No additional AI browser dependency required for a deterministic authorization flow. |

Do not install a library merely because it has a login method. Recheck current versions, licenses, dependency security and repository architecture if a future implementation requires a new dependency.

References: [Playwright documentation](https://playwright.dev/docs/intro), [X OAuth 2.0 authorization code](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code), [X automation rules](https://help.x.com/en/rules-and-policies/x-automation). X's published rules disallow non-API website automation and circumvention of rate limits.

## 5. Repository integration and scope

Existing components to inspect before any approved implementation:

- [SourceCredential](../../libs/monitoring/domain/entities/source-credential.ts) and [credential controller](../../libs/monitoring/interfaces/rest/source-credential.controller.ts): ownership, status, creation, rotation, revocation.
- [OAuth2SourceCredentialRefresher](../../libs/monitoring/adapters/credentials/oauth2-source-credential-refresher.ts): existing guarded OAuth refresh flow; do not duplicate.
- [SourceCredentialVaultPort](../../libs/monitoring/ports/source-credential-vault.port.ts): existing encrypted credential authority.
- [X collector README](../../apps/x-collector/README.md) and [provider documentation](../providers/x-twitter.md): distinct operator-provisioned private collector.
- Existing Sources Flutter feature and generated REST clients.

Keep agent intent and diagnostics outside provider SDKs. Implement any missing connection lifecycle as small use cases in the owning monitoring context, with provider-specific adapters and explicit capability registration in composition. No second IAM, account pool, login-form system, password manager, general-purpose automation service or new database unless a verified requirement makes it necessary.

The agent-facing surface should return only provider, connection ID, permitted account label, sanitized state, next action, correlation ID and verification outcome. Never expose raw credentials, authorization artifacts or provider responses.

## 6. Acceptance criteria for a future approved implementation

Use a synthetic identity provider and synthetic credentials for automated tests. The minimum scenarios are:

- Already healthy: no unnecessary reauthorization.
- Expired access token: supported refresh succeeds; no interactive prompt.
- Invalid refresh authorization: reconnect required.
- Official consent: correct account, workspace and scopes; verified completion.
- Human action required: no automatic challenge bypass; cancellation and timeout work.
- Wrong account, wrong tenant, stale or replayed callback: rejected without changing a valid connection.
- Disconnect/revoke: subsequent operations cannot access the revoked credential.
- Restart: stale attempts cannot silently activate a connection.
- Rate limit, provider outage, empty result: correctly distinguished from invalid authorization.
- Logs, traces, API responses, screenshots and agent outputs: no secret material.
- Existing Scweet collector and its private provisioning boundary remain unchanged.

Run focused credential lifecycle, architecture, API contract and Flutter tests appropriate to the actual code change. A live official X read check requires separately approved API entitlement, account, budget and permitted data use. A fixture E2E pass is not evidence of real X access or Scweet compatibility.

## 7. Confidence and unknowns

These are engineering confidence estimates, not measured probabilities:

| Outcome | Confidence (out of 10) |
| --- | ---: |
| Agent detects connection state and selects the appropriate next action | 9 |
| Operator completes official sign-in or MFA through provider UI | 9, assuming an accessible account and provider |
| Official OAuth lifecycle and secure storage work with existing application architecture | 8 |
| Authorized X API collection | 7, conditional on endpoint entitlement, scopes, budget and live qualification |
| Fully unattended unofficial X login and compatibility with existing Scweet input | Not qualified; no successful live test and not a recommended implementation path |

There is no defensible numerical success probability for unofficial automated X login or a guarantee that every field expected by Scweet can be acquired and reused. The provider's changing behavior and access policy are external dependencies. Do not convert a confidence score for an official sign-in flow into a success rate for the existing cookie-based collector.

## 8. Agent handoff summary

When explicitly asked to connect or reconnect, use the supported connection API, hand any official authentication/consent step to the owner, then verify the authorized source and report the result. If only the private collector's provisioning is available, report that the operator must address it; do not implement or execute browser-session extraction or replay. Keep all future implementation in a separately reviewed PR; this document is instructions for a proposed authorized workflow, not a claim that these capabilities already exist.
