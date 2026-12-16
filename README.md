# DUAK Node Backend

Express + MySQL user-management API with hierarchical access, per-user permission overrides, rotating refresh sessions, audit logs, and authenticated WebSocket events.

## Setup

1. Copy `.env.example` to `.env` and set secrets.
2. Run `npm run db:setup` (creates `duak_node` and the initial admin).
3. Run `npm run dev`.

Initial local admin: `admin@duak.local` / `Admin@123`. Change this password after first login.

