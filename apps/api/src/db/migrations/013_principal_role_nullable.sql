-- MCP N5 (round 3): a principal disabled before it ever signed in has no role
-- yet; its first claim seeds it. A claim never raises a stored role.
ALTER TABLE principal_roles ALTER COLUMN role DROP NOT NULL;
