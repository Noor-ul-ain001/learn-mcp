// The test database started by test/global-setup.ts. A fixed local port, no
// TLS, a throwaway in-memory database: never your Neon branches.
export const TEST_DATABASE_PORT = 54329;
export const TEST_DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_DATABASE_PORT}/postgres?sslmode=disable`;
