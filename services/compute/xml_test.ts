import { assertEquals, assertRejects } from "@std/assert";
import { Cage, compile } from "./workers.ts";

async function run(body: string, endowments = ["Xml"]) {
  const cage = new Cage("xml.js");
  try {
    await cage.load(
      compile(
        "xml.js",
        `
      export const reads=[];
      export const queries={};
      export const plan=()=>[];
      export async function finish(inputs, outputs){${body}}
    `,
      ),
      endowments,
    );
    await cage.ask({ inputs: {}, seed: 0 });
    return (await cage.ask({ outputs: [] })).out;
  } finally {
    cage.close();
  }
}

Deno.test("Xml requires a declaration, is frozen, and exposes no host constructors", async () => {
  await assertRejects(
    () => run('return Xml.parse("<iq/>");', []),
    Error,
    "Xml is not endowed",
  );
  assertEquals(await run("return [Object.isFrozen(Xml), typeof fetch];"), [true, "undefined"]);
  await assertRejects(
    () => run('return Xml.parse.constructor("return Deno")();'),
    Error,
    "Function.prototype.constructor",
  );
});

Deno.test("Xml.parse resolves inherited, prefixed namespaces and CDATA cleanly", async () => {
  assertEquals(
    await run(`
      const doc = Xml.parse('<iq xmlns="jabber:client" id="1"><x:foo xmlns:x="urn:x"><x:bar k="v"><![CDATA[1 < 2 & ]]>&gt; ok</x:bar></x:foo></iq>');
      return {
        name: doc.name,
        uri: doc.uri,
        id: doc.attrs.id,
        fooUri: doc.children[0].uri,
        barLocal: doc.children[0].children[0].local,
        barText: doc.children[0].children[0].children[0],
        protoPolluted: "polluted" in doc.children[0].attrs,
      };
    `),
    {
      name: "iq",
      uri: "jabber:client",
      id: "1",
      fooUri: "urn:x",
      barLocal: "bar",
      barText: "1 < 2 & > ok",
      protoPolluted: false,
    },
  );
});

Deno.test("Xml.parse rejects DTDs, XXE, billion laughs, processing instructions, malformed XML, and size/depth bombs", async () => {
  for (
    const bad of [
      '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><msg>&xxe;</msg>',
      '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><msg>&lol2;</msg>',
      '<?xml-stylesheet type="text/xsl" href="x.xsl"?><iq/>',
      "<open><unclosed>",
      "<a/><b/>",
      "<a x='1' x='2'/>",
      "plain text",
      '<a attr="&#x110000;"/>',
    ]
  ) {
    await assertRejects(() => run(`return Xml.parse(${JSON.stringify(bad)});`), Error);
  }
  await assertRejects(() => run('return Xml.parse("<a><b/></a>", { maxDepth: 1 });'), Error, "depth");
  await assertRejects(() => run('return Xml.parse("<a/>", { maxBytes: 2 });'), Error, "bytes");
});

Deno.test("Xml.element validates names, auto-escapes text, accepts Xml.node, and rejects invalid XML chars", async () => {
  assertEquals(
    await run('return Xml.element("message", { id: "1", to: "a&b" }, Xml.node("body", {}, "<hi> & you"), "</body><evil/>");'),
    '<message id="1" to="a&amp;b"><body>&lt;hi&gt; &amp; you</body>&lt;/body&gt;&lt;evil/&gt;</message>',
  );
  await assertRejects(() => run('return Xml.element("bad tag", {});'), Error, "Invalid XML element name");
  await assertRejects(() => run('return Xml.element("message", {}, { xml: "<evil/>" });'), Error, "Xml.node");
  await assertRejects(() => run('return Xml.escape("bad\\x00char");'), Error, "disallowed XML 1.0");
});
