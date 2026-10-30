# Baoluo administration

The Console exposes `/api/baoluo/*` behind its independent administrator session. Its backend signs requests to `http://127.0.0.1:<management-port>/internal/admin/v1`. The browser cannot supply the Gateway's credential or trusted administrator identity.

Supported operations include users, roles, feature/entitlement settings, templates, Luopan configuration, tenant status/logs/restarts, login links, product-template usage, and audit data. Gateway owns the business data and policy overlays; Console owns administrator accounts, sessions, and operations history.

The model-management page stores a write-only Qianwen API key and independently assigns the conversation, image and video analysis, Dewu matching, product compliance, and product-angle routes. Unassigned routes keep their existing configuration. Assignments take effect for subsequent conversations or plugin jobs; the page reports observed configuration as a hint, not as a guarantee of the effective route. Free quota and billing remain owned by the Qianwen platform. The key is stored on the Gateway host: tenants running under the same operating-system account are not isolated from that account's files.

Project controls use ConsoleAgent's WebSocket connection. The current agent process manager is Windows-specific. Linux integration can exercise the Console/Gateway/DSH API path with no agent; service-control testing requires a separately reviewed Linux process-manager adjustment.
