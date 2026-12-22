# Baoluo administration

### Product feedback

Members submit issues and suggestions from Settings and can refresh their own status list. The tenant Gateway serves `GET` and `POST /api/baoluo/product-feedback` on the tenant origin. Its login cookie identifies the account. The `X-Feedback-Scope` header must match the account scope supplied to the tenant process through `DSH_GATEWAY_TENANT_SCOPE`. An older Gateway without this scope leaves the new Settings section hidden.

Administrators use **反馈与评价** to review the description, optional screenshot and status. The member sees the status only, without administrator tags or remarks. Product reports do not affect message ratings. Preserve the Gateway state directory containing `feedback-triage.json` and its sibling `feedback-triage.json.products` directory together when backing up or migrating. Screenshots are stored separately from the list metadata. Removing and recreating an account with a new principal isolates it from the previous account's reports.

The Console exposes `/api/baoluo/*` behind its independent administrator session. Its backend signs requests to `http://127.0.0.1:<management-port>/internal/admin/v1`. The browser cannot supply the Gateway's credential or trusted administrator identity.

Supported operations include users, roles, feature/entitlement settings, templates, Luopan configuration, tenant status/logs/restarts, login links, product-template usage, and audit data. Gateway owns the business data and policy overlays; Console owns administrator accounts, sessions, and operations history.

The model-management page stores a write-only Qianwen API key and independent drafts for the conversation, image and video analysis, Dewu matching, product compliance, and product-angle routes. Saving a draft does not change tenants: an administrator must publish it, and running tenant backends must be restarted to use the published configuration. The page reports observed configuration as a hint, not as a guarantee of the effective route. Free quota and billing remain owned by the Qianwen platform. The key is stored on the Gateway host: tenants running under the same operating-system account are not isolated from that account's files. See [Gateway upgrade instructions](gateway/README.md) before replacing an existing deployment.

The conversation model picker can be enabled per tenant through `/api/baoluo/models/selection`. Its ordered allowlist takes effect from the Gateway state file without publishing a model draft or restarting tenant backends. Requests use the shared Gateway administrator ETag; the Console sends this endpoint to the Gateway even when `baoluo.model_admin_url` points to a standalone model-draft service.

Project controls use ConsoleAgent's WebSocket connection. The current agent process manager is Windows-specific. Linux integration can exercise the Console/Gateway/DSH API path with no agent; service-control testing requires a separately reviewed Linux process-manager adjustment.

The proxy-health page checks the addresses configured under `proxy_health.targets` in the private Console configuration. Each target has `ip` and `label` fields; the example configuration leaves the list empty. Before upgrading an existing installation that used built-in targets, copy every current target and label into that private configuration and verify the list before restarting Console. An empty list produces a warning and no registration checks. Target addresses and probe credentials must not be committed. Optional egress probes use the separate local `probe/` files and are disabled by default.

Administrator menu visibility controls navigation only and does not restrict API access. New or changed Console administrator passwords must contain at least 12 characters; existing shorter passwords remain usable for login. A member's explicit default-password reset does not invalidate existing business sessions.
