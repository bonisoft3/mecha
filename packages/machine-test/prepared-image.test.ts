import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { preparedImage } from "./prepared-image.ts";

Deno.test("prepared images invalidate on input changes and reject damaged data", async () => {
  const dir = await Deno.makeTempDir({ prefix: "prepared-image-" });
  const path = pathToFileURL(`${dir}/root.image`);
  let built = 0;
  const create = () => Promise.resolve(new Blob([`root-${++built}`]));
  try {
    assert.equal(
      (await preparedImage(path, { sql: "a" }, create)).reused,
      false,
    );
    const reused = await preparedImage(path, { sql: "a" }, create);
    assert.equal(reused.reused, true);
    assert.equal(await reused.image.text(), "root-1");
    const changed = await preparedImage(path, { sql: "b" }, create);
    assert.equal(changed.reused, false);
    assert.equal(await changed.image.text(), "root-2");
    assert.equal(built, 2);
    const bytes = await Deno.readFile(path);
    bytes[bytes.length - 1] ^= 1;
    await Deno.writeFile(path, bytes);
    await assert.rejects(
      () => preparedImage(path, { sql: "b" }, create),
      /integrity/,
    );
    assert.equal(built, 2, "corruption must not silently rebuild");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
