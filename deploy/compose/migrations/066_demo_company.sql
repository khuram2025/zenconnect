-- 066 (owner: build plan P0-04): marks a demo company.
-- A demo company (the seeded "Northwind Demo", deploy/demo/) holds made-up people, customers and
-- six months of generated history for sales demos. The console shows a "Demo data" pill on every
-- page of a demo company and on no other company, and with LIVE_SIMULATOR=demo only demo companies
-- get simulated live traffic. Real companies keep demo = false; nothing else reads the flag.
-- Tenant users already read their own tenants row (001 tenant_self, SELECT granted to zen_app).

ALTER TABLE tenants ADD COLUMN demo boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN tenants.demo IS 'Made-up company for demos (deploy/demo). The console labels its pages "Demo data".';
