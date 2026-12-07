import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// One atomically replaced entry bounds storage across code edits. Only fixture
// construction is reused; callers still open isolated engines and execute cases.
export async function preparedImage(
  path: URL,
  inputs: unknown,
  create: () => Promise<Blob>,
): Promise<{ image: Blob; reused: boolean }> {
  const key = digest(JSON.stringify(inputs));
  let saved: Uint8Array<ArrayBuffer> | undefined;
  try {
    saved = await Deno.readFile(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (saved) {
    const end = saved.indexOf(10);
    if (end < 0 || end > 1024) throw Error("invalid prepared-image header");
    const header = JSON.parse(new TextDecoder().decode(saved.subarray(0, end)));
    const bytes = saved.subarray(end + 1);
    if (
      header.version !== 1 || typeof header.key !== "string" ||
      header.digest !== digest(bytes)
    ) {
      throw Error("invalid prepared-image integrity");
    }
    if (header.key === key) return { image: new Blob([bytes]), reused: true };
  }
  const image = await create();
  const bytes = new Uint8Array(await image.arrayBuffer());
  const header = new TextEncoder().encode(
    JSON.stringify({ version: 1, key, digest: digest(bytes) }) + "\n",
  );
  const encoded = new Uint8Array(header.length + bytes.length);
  encoded.set(header);
  encoded.set(bytes, header.length);
  const parent = new URL("./", path);
  await Deno.mkdir(parent, { recursive: true });
  const temporary = await Deno.makeTempFile({
    dir: fileURLToPath(parent),
    prefix: ".prepared-",
  });
  let renamed = false;
  try {
    await Deno.writeFile(temporary, encoded);
    await Deno.rename(temporary, path);
    renamed = true;
  } finally {
    if (!renamed) await Deno.remove(temporary);
  }
  return { image, reused: false };
}
