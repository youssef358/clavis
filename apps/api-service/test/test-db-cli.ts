// The worktree's test database, from the command line:
//
//   pnpm --filter @clavis/api-service --silent test:db:name   # prints its name
//   pnpm --filter @clavis/api-service test:db:drop            # drops it, before removing the worktree
//
// The name is the one the tests use (test/helpers/test-db-name.ts). The drop also drops the
// databases a suite derives from it, and refuses anything that is not a test database.
import { dropTestDatabase } from "./helpers/test-db.js";
import { testDatabase } from "./helpers/test-db-name.js";

const command = process.argv[2];
const database = testDatabase();

if (command === "name") {
  console.log(database.name);
} else if (command === "drop") {
  const dropped = await dropTestDatabase(database.ownerUrl);
  console.log(
    dropped.length === 0
      ? `test:db:drop: ${database.name} does not exist`
      : `test:db:drop: dropped ${dropped.join(", ")}`,
  );
} else {
  console.error("usage: tsx test/test-db-cli.ts name | drop");
  process.exitCode = 2;
}
