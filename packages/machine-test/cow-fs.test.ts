import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { CowFS } from "./cow-fs.ts";

const read = (fs: CowFS, path: string) => {
	const bytes = new Uint8Array(fs.lstat(path).size);
	const fd = fs.open(path);
	try {
		fs.read(fd, bytes, 0, bytes.length, 0);
	} finally {
		fs.close(fd);
	}
	return bytes;
};

Deno.test("forks share unchanged blocks but isolate writes from both sides, including old descriptors", () => {
	const parent = new CowFS();
	parent.writeFile("/row", new Uint8Array(8192 * 3).fill(7));
	const fd = parent.open("/row");
	const child = parent.fork();
	assertEquals(child.stats.copiedBytes, 0);
	parent.write(fd, new Uint8Array([1]), 0, 1, 8192);
	assertEquals(read(child, "/row")[8192], 7);
	const descendant = child.fork();
	const cf = child.open("/row");
	child.write(cf, new Uint8Array([2]), 0, 1, 0);
	assertEquals(child.stats.copiedBytes, 8192);
	assertEquals(read(descendant, "/row")[0], 7);
	assertEquals(read(parent, "/row")[0], 7);
	child.close(cf);
	parent.close(fd);
});

Deno.test("truncation, sparse extension, rename, unlink and inode reuse preserve older snapshots", () => {
	const parent = new CowFS();
	parent.mkdir("/dir");
	parent.writeFile("/dir/data", new Uint8Array(16384).fill(7));
	const child = parent.fork();
	child.truncate("/dir/data", 3);
	child.truncate("/dir/data", 16384);
	assertEquals(
		read(child, "/dir/data").slice(0, 6),
		new Uint8Array([7, 7, 7, 0, 0, 0]),
	);
	assertEquals(read(child, "/dir/data")[8192], 0);
	const fd = child.open("/dir/data");
	child.rename("/dir", "/moved");
	child.unlink("/moved/data");
	child.writeFile("/moved/data", "new");
	child.write(fd, new Uint8Array([9]), 0, 1, 0);
	assertEquals(new TextDecoder().decode(read(child, "/moved/data")), "new");
	assertEquals(read(parent, "/dir/data")[0], 7);
	assertThrows(() => parent.lstat("/moved"), Error, "ENOENT");
	child.close(fd);
});

Deno.test("a checkpointed in-memory directory forks into independently committing PostgreSQL instances", async () => {
	const fs = new CowFS();
	const db = await PGlite.create({ fs });
	try {
		await db.exec(
			"CREATE TABLE probe (id integer PRIMARY KEY, value text); INSERT INTO probe VALUES (1, 'base'); CHECKPOINT",
		);
		const snapshot = fs.fork();
		const a = await PGlite.create({ fs: snapshot.fork() });
		const b = await PGlite.create({ fs: snapshot.fork() });
		try {
			await a.exec(
				"UPDATE probe SET value = 'a'; CREATE TABLE only_a (n integer)",
			);
			await b.exec("UPDATE probe SET value = 'b'");
			await db.exec("UPDATE probe SET value = 'parent'");
			for (
				const [instance, expected] of [[a, "a"], [b, "b"], [
					db,
					"parent",
				]] as const
			) {
				assertEquals((await instance.query("SELECT value FROM probe")).rows, [{
					value: expected,
				}]);
			}
			assertEquals(
				(await b.query("SELECT to_regclass('only_a') AS table_name")).rows,
				[{ table_name: null }],
			);
		} finally {
			await a.close();
			await b.close();
		}
	} finally {
		await db.close();
	}
});
