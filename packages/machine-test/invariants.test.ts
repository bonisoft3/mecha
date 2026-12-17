import assert from "node:assert/strict";
import { PGlite, type PGliteOptions } from "npm:@electric-sql/pglite@0.5.17";
import { pg_ivm } from "npm:@electric-sql/pglite-pg_ivm@0.0.9";
import { loadIncrementalViews } from "../incremental-views/runtime.ts";
import { installInvariants, type InvariantMap } from "./invariants.ts";
import { hasInstalledImmvs, openRollbackDatabase } from "./database.ts";
import { ForkableDatabase } from "./snapshot.ts";

const createDb = (initial: Omit<PGliteOptions, "dataDir" | "fs" | "loadDataDir"> = {}) =>
	ForkableDatabase.create(
		{ ...initial, extensions: { pg_ivm, ...initial.extensions } },
		async (opts) => loadIncrementalViews(await PGlite.create(opts)),
	);

const schemaSql = `
	CREATE ROLE app_user;
	CREATE TABLE deck (id text PRIMARY KEY, status text NOT NULL);
	CREATE TABLE card (id text PRIMARY KEY, deck_id text NOT NULL, status text NOT NULL);
	GRANT SELECT, INSERT, UPDATE, DELETE ON deck, card TO app_user;
`;

const invariants: InvariantMap = {
	"complete-deck-no-running-card": {
		sql: `
			SELECT d.id AS deck_id, c.id AS card_id
			FROM public.deck d
			JOIN public.card c ON c.deck_id = d.id
			WHERE d.status = 'complete' AND c.status = 'running'
		`,
		note: "a complete deck has no running card",
	},
};

Deno.test("zero-size-collection IVM invariant passes across valid writes", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await installInvariants(conn, invariants);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'running');");
			await conn.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');");
			await conn.exec("UPDATE card SET status = 'done' WHERE id = 'c1';");
			await conn.exec("UPDATE deck SET status = 'complete' WHERE id = 'd1';");
			await conn.exec("DELETE FROM card WHERE id = 'c1';");
		});
	} finally {
		await db.close();
	}
});

Deno.test("non-empty initial snapshot fails loudly on install", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'complete');");
			await conn.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');");
			await assert.rejects(
				() => installInvariants(conn, invariants),
				/invariant "complete-deck-no-running-card" violated in initial state:.*"deck_id":"d1"/,
			);
		});
	} finally {
		await db.close();
	}
});

Deno.test("intra-transaction transient violation repaired before commit passes", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await installInvariants(conn, invariants);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'running');");
			await conn.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');");
			await conn.transaction(async (tx) => {
				await tx.exec("UPDATE deck SET status = 'complete' WHERE id = 'd1';");
				await tx.exec("UPDATE card SET status = 'done' WHERE id = 'c1';");
			});
		});
	} finally {
		await db.close();
	}
});

Deno.test("rolled-back violation passes without poisoning later commits", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await installInvariants(conn, invariants);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'complete');");
			await assert.rejects(
				() =>
					conn.transaction(async (tx) => {
						await tx.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');");
						throw new Error("abort caller");
					}),
				/abort caller/,
			);
			await conn.exec("INSERT INTO card VALUES ('c2', 'd1', 'done');");
		});
	} finally {
		await db.close();
	}
});

Deno.test("committed violation fails immediately at commit even under SET LOCAL ROLE app_user", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await installInvariants(conn, invariants);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'complete');");
			await assert.rejects(
				() => conn.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');"),
				/invariant "complete-deck-no-running-card" violated: .*"card_id": "c1"/,
			);
			await assert.rejects(
				() =>
					conn.transaction(async (tx) => {
						await tx.exec("SET LOCAL ROLE app_user;");
						await tx.exec("INSERT INTO card VALUES ('c2', 'd1', 'running');");
					}),
				/invariant "complete-deck-no-running-card" violated: .*"card_id": "c2"/,
			);
			await conn.transaction(async (tx) => {
				await tx.exec("SET LOCAL ROLE app_user;");
				await tx.exec("INSERT INTO card VALUES ('c3', 'd1', 'running');");
				await tx.exec("UPDATE card SET status = 'done' WHERE id = 'c3';");
			});
		});
	} finally {
		await db.close();
	}
});

Deno.test("ForkableDatabase.rollbackFork fails loudly when pg_ivm IMMVs are installed", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await installInvariants(conn, invariants);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'complete');");
		});
		await assert.rejects(
			() => db.rollbackFork(),
			/rollbackFork is unsupported on PGlite while pg_ivm IMMVs are installed/,
		);
		const fork = await db.fork();
		try {
			await fork.use(async (conn) => {
				await assert.rejects(
					() => conn.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');"),
					/invariant "complete-deck-no-running-card" violated/,
				);
			});
		} finally {
			await fork.close();
		}
	} finally {
		await db.close();
	}
});

Deno.test("only a retained reducer step advances rows and sequences", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(async (connection) => {
			await connection.exec("CREATE TABLE history (id serial, event text)");
			for (const event of ["first", "discard", "last"]) {
				let accepted = false;
				const branch = await openRollbackDatabase(connection, {
					onClose: () => Promise.resolve(),
					accepted: () => accepted,
				});
				try {
					await branch.use((d) =>
						d.transaction((tx) => tx.query("INSERT INTO history(event) VALUES ($1)", [event]))
					);
					accepted = event !== "discard";
				} finally {
					await branch.close();
				}
			}
			assert.deepEqual((await connection.query("SELECT * FROM history ORDER BY id")).rows, [
				{ id: 1, event: "first" },
				{ id: 2, event: "last" },
			]);
		});
	} finally {
		await db.close();
	}
});

Deno.test("openRollbackDatabase enforces deferred constraint triggers per savepoint boundary", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await conn.exec(`
				CREATE FUNCTION public.check_no_running() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					IF EXISTS (
						SELECT 1 FROM public.deck d JOIN public.card c ON c.deck_id = d.id
						WHERE d.status = 'complete' AND c.status = 'running'
					) THEN
						RAISE EXCEPTION 'deferred constraint violated';
					END IF;
					RETURN NULL;
				END; $$;
				CREATE CONSTRAINT TRIGGER deck_no_running_check
					AFTER INSERT OR UPDATE OR DELETE ON public.deck
					DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_no_running();
				CREATE CONSTRAINT TRIGGER card_no_running_check
					AFTER INSERT OR UPDATE OR DELETE ON public.card
					DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_no_running();
				INSERT INTO deck VALUES ('d1', 'running');
				INSERT INTO card VALUES ('c1', 'd1', 'running');
			`);
		});
		const fork = await db.rollbackFork();
		try {
			await fork.use(async (conn) => {
				await conn.transaction(async (tx) => {
					await tx.exec("INSERT INTO card VALUES ('c2', 'd1', 'done');");
				});
				await conn.transaction(async (tx) => {
					await tx.exec("UPDATE deck SET status = 'complete' WHERE id = 'd1';");
					await tx.exec("UPDATE card SET status = 'done' WHERE id = 'c1';");
				});
				await assert.rejects(
					() =>
						conn.transaction(async (tx) => {
							await tx.exec("INSERT INTO card VALUES ('c3', 'd1', 'running');");
						}),
					/deferred constraint violated/,
				);
				await conn.transaction(async (tx) => {
					await tx.exec("INSERT INTO card VALUES ('c4', 'd1', 'done');");
				});
			});
		} finally {
			await fork.close();
		}
	} finally {
		await db.close();
	}
});

Deno.test("CowFS snapshot fork and dumpDataDir restore preserve pg_ivm triggers", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await installInvariants(conn, invariants);
			await conn.exec("INSERT INTO deck VALUES ('d1', 'complete');");
		});

		const image = await db.snapshot();
		const fork1 = await image.fork();
		try {
			await fork1.use(async (conn) => {
				await assert.rejects(
					() => conn.exec("INSERT INTO card VALUES ('c1', 'd1', 'running');"),
					/invariant "complete-deck-no-running-card" violated/,
				);
			});
		} finally {
			await fork1.close();
		}

		const archive = await db.use((conn) => conn.dumpDataDir("none"));
		const restored = await loadIncrementalViews(
			await PGlite.create({ loadDataDir: archive, extensions: { pg_ivm } }),
		);
		try {
			await assert.rejects(
				() => restored.exec("INSERT INTO card VALUES ('c2', 'd1', 'running');"),
				/invariant "complete-deck-no-running-card" violated/,
			);
		} finally {
			await restored.close();
		}
	} finally {
		await db.close();
	}
});

Deno.test("unsupported pg_ivm SQL, invalid names, and multi-statement SQL fail loudly", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await assert.rejects(
				() =>
					installInvariants(conn, {
						"left-join": {
							sql:
								"SELECT d.id FROM public.deck d LEFT JOIN public.card c ON c.deck_id = d.id",
							note: "unsupported outer join",
						},
					}),
				/invariant "left-join":/,
			);
			await assert.rejects(
				() =>
					installInvariants(conn, {
						BadName: { sql: "SELECT id FROM public.deck", note: "bad" },
					}),
				/invalid invariant name/,
			);
			await assert.rejects(
				() =>
					installInvariants(conn, {
						"a-b": { sql: "SELECT id FROM public.deck", note: "first" },
						a_b: { sql: "SELECT id FROM public.deck", note: "collide" },
					}),
				/normalize to the same identifier/,
			);
			await assert.rejects(
				() =>
					installInvariants(conn, {
						"multi-stmt": {
							sql: "SELECT id FROM public.deck; DROP TABLE public.deck",
							note: "bad",
						},
					}),
				/single SELECT query without semicolons/,
			);
		});
	} finally {
		await db.close();
	}
});

Deno.test("openRollbackDatabase preserves INITIALLY IMMEDIATE vs INITIALLY DEFERRED constraints across savepoints", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(async (conn) => {
			await conn.exec(`
				CREATE TABLE parent (id text PRIMARY KEY);
				CREATE TABLE child (
					id text PRIMARY KEY,
					parent_id text NOT NULL REFERENCES parent(id) DEFERRABLE INITIALLY IMMEDIATE,
					parent_deferred_id text NOT NULL REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED
				);
				INSERT INTO parent VALUES ('p1');
			`);
		});
		const fork = await db.rollbackFork();
		try {
			await fork.use(async (conn) => {
				// First savepoint succeeds cleanly.
				await conn.transaction(async (tx) => {
					await tx.exec("INSERT INTO child VALUES ('c1', 'p1', 'p1');");
				});
				// Second savepoint: INITIALLY IMMEDIATE constraint must fail mid-statement before parent row exists,
				// whereas INITIALLY DEFERRED stays deferred until savepoint release.
				await assert.rejects(
					() =>
						conn.transaction(async (tx) => {
							await tx.exec(
								"INSERT INTO child VALUES ('c2', 'missing_immediate', 'p1');",
							);
							await tx.exec("INSERT INTO parent VALUES ('missing_immediate');");
						}),
					/violates foreign key constraint/,
				);
				await conn.transaction(async (tx) => {
					await tx.exec(
						"INSERT INTO child VALUES ('c3', 'p1', 'p2_deferred');",
					);
					await tx.exec("INSERT INTO parent VALUES ('p2_deferred');");
				});
			});
		} finally {
			await fork.close();
		}
	} finally {
		await db.close();
	}
});

Deno.test("hasInstalledImmvs detects direct pg_ivm views without test invariants", async () => {
	const db = await createDb();
	try {
		await db.use(async (conn) => {
			await conn.exec(schemaSql);
			await conn.exec("CREATE EXTENSION IF NOT EXISTS pg_ivm;");
			assert.equal(await hasInstalledImmvs(conn), false);
			await conn.exec(
				"SELECT pgivm.create_immv('public.running_cards', 'SELECT id FROM public.card WHERE status = ''running''');",
			);
			assert.equal(await hasInstalledImmvs(conn), true);
		});
		await assert.rejects(
			() => db.rollbackFork(),
			/rollbackFork is unsupported on PGlite while pg_ivm IMMVs are installed/,
		);
	} finally {
		await db.close();
	}
});

Deno.test("openRollbackDatabase restores deferred constraints in schemas outside search_path", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(async (conn) => {
			await conn.exec(`
				CREATE SCHEMA billing;
				CREATE TABLE billing.parent (id text PRIMARY KEY);
				CREATE TABLE billing.child (
					id text PRIMARY KEY,
					parent_id text NOT NULL,
					CONSTRAINT shared_fk FOREIGN KEY (parent_id) REFERENCES billing.parent(id) DEFERRABLE INITIALLY DEFERRED
				);
			`);
		});
		const fork = await db.rollbackFork();
		try {
			await fork.use(async (conn) => {
				await conn.transaction(async (tx) => {
					await tx.exec("INSERT INTO billing.child VALUES ('c1', 'p1');");
					await tx.exec("INSERT INTO billing.parent VALUES ('p1');");
				});
			});
		} finally {
			await fork.close();
		}
	} finally {
		await db.close();
	}
});
