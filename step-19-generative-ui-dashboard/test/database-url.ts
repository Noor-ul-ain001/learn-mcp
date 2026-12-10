// The test databases started by test/global-setup.ts. Fixed local ports, no
// TLS, throwaway in-memory databases: never your Neon branches.
//
// Two, like production: the shared database every shared-tier company uses,
// and one dedicated database for the enterprise company (TENANT_DB_ENTERPRISE).
export const TEST_DATABASE_PORT = 54329;
export const TEST_DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_DATABASE_PORT}/postgres?sslmode=disable`;

export const TEST_ENTERPRISE_DATABASE_PORT = 54330;
export const TEST_ENTERPRISE_DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_ENTERPRISE_DATABASE_PORT}/postgres?sslmode=disable`;
