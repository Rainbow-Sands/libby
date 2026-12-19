// The server the database tests run against, as a URL whose user may create
// databases. It defaults to the one `pnpm test:db:up` starts
// (docker-compose.test.yml). The tests only create and drop databases of
// their own, named libby_test_*.
export function testServerUrl(): string {
  return process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:55432/postgres";
}

export function databaseUrl(serverUrl: string, database: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  return url.toString();
}
