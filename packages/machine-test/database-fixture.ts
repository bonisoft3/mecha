import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import {
  type DatabaseFactory,
  type DatabaseImage,
  ForkableDatabase,
} from "./snapshot.ts";

export type FixtureDatabase = PGlite;

export type DatabasePreparation = (database: PGlite) => Promise<void>;

export interface DatabaseFixture {
  fork(): Promise<FixtureDatabase>;
}

async function retainDatabaseImage(
  factory: DatabaseFactory,
  prepare: DatabasePreparation,
): Promise<DatabaseImage> {
  const database = await ForkableDatabase.create({}, factory);
  try {
    await database.use(prepare);
    return await database.snapshot();
  } finally {
    await database.close();
  }
}

export function databaseFixture(
  factory: DatabaseFactory,
  prepare: DatabasePreparation,
): DatabaseFixture {
  let image: Promise<DatabaseImage> | undefined;
  return {
    async fork() {
      image ??= retainDatabaseImage(factory, prepare);
      const fork = await (await image).fork();
      const database = await fork.use(async (database) => database);
      return new Proxy(database, {
        get(target, property) {
          if (property === "close") return () => fork.close();
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}
