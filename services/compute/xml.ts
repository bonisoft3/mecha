import { SaxesParser } from "npm:saxes@6.0.0";

export type XmlElement = {
  name: string;
  local: string;
  prefix: string;
  uri: string;
  attrs: Record<string, string>;
  children: (XmlElement | string)[];
};

export type XmlParseOptions = {
  maxBytes?: number;
  maxDepth?: number;
};

const DEFAULT_MAX_BYTES = 65_536;
const DEFAULT_MAX_DEPTH = 32;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_NAME = /^[A-Za-z_:][A-Za-z0-9._:-]*$/;
const DISALLOWED_XML = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;
const encoder = new TextEncoder();
const NODE_BRANDS = new WeakSet<object>();

export type XmlNode = { readonly xml: string };
export type XmlChild = XmlNode | string | false | null | undefined;

function assertXmlName(name: string, kind: string) {
  if (!name || !VALID_NAME.test(name)) {
    throw new Error(`Invalid XML ${kind} name: ${JSON.stringify(name)}`);
  }
}

function escape(value: string): string {
  if (typeof value !== "string") throw new TypeError("XML text value must be a string");
  if (DISALLOWED_XML.test(value) || !value.isWellFormed()) {
    throw new Error("XML text contains disallowed XML 1.0 characters");
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function renderTag(
  name: string,
  attrs: Record<string, string | number | undefined> = {},
  children: XmlChild[],
): string {
  assertXmlName(name, "element");
  let out = `<${name}`;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    assertXmlName(k, "attribute");
    out += ` ${k}="${escape(String(v))}"`;
  }
  let body = "";
  for (const child of children) {
    if (child === false || child === null || child === undefined) continue;
    if (typeof child === "string") {
      body += escape(child);
    } else if (typeof child === "object" && NODE_BRANDS.has(child)) {
      body += child.xml;
    } else {
      throw new TypeError("XML element children must be strings or Xml.node() elements");
    }
  }
  return body ? `${out}>${body}</${name}>` : `${out}/>`;
}

function node(
  name: string,
  attrs: Record<string, string | number | undefined> = {},
  ...children: XmlChild[]
): XmlNode {
  const fragment = Object.freeze({ xml: renderTag(name, attrs, children) });
  NODE_BRANDS.add(fragment);
  return fragment;
}

function element(
  name: string,
  attrs: Record<string, string | number | undefined> = {},
  ...children: XmlChild[]
): string {
  return renderTag(name, attrs, children);
}

function parse(source: string, { maxBytes = DEFAULT_MAX_BYTES, maxDepth = DEFAULT_MAX_DEPTH }: XmlParseOptions = {}): XmlElement {
  if (typeof source !== "string") throw new TypeError("XML source must be a string");
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new RangeError("maxBytes must be a positive integer");
  if (!Number.isInteger(maxDepth) || maxDepth <= 0) throw new RangeError("maxDepth must be a positive integer");
  if (encoder.encode(source).byteLength > maxBytes) throw new RangeError(`XML input exceeds ${maxBytes} bytes`);

  const parser = new SaxesParser({ xmlns: true, position: true });
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  parser.on("doctype", () => {
    throw new Error("XML DTD declarations are forbidden");
  });
  parser.on("processinginstruction", (pi: { target: string }) => {
    throw new Error(`XML processing instruction <?${pi.target}?> is forbidden`);
  });
  parser.on("opentag", (tag: {
    name: string;
    local: string;
    prefix: string;
    uri: string;
    attributes: Record<string, { value: string }>;
  }) => {
    if (stack.length >= maxDepth) throw new RangeError(`XML depth exceeds ${maxDepth}`);
    const attrs: Record<string, string> = Object.create(null);
    for (const [key, attr] of Object.entries(tag.attributes)) {
      if (UNSAFE_KEYS.has(key)) throw new Error(`Forbidden XML attribute name: ${key}`);
      attrs[key] = attr.value;
    }
    const node: XmlElement = {
      name: tag.name,
      local: tag.local,
      prefix: tag.prefix,
      uri: tag.uri,
      attrs,
      children: [],
    };
    if (stack.length > 0) stack[stack.length - 1].children.push(node);
    else root = node;
    stack.push(node);
  });
  const appendText = (text: string) => {
    const current = stack[stack.length - 1];
    if (!current) {
      if (text.trim()) throw new Error("XML text outside root element");
      return;
    }
    const last = current.children[current.children.length - 1];
    if (typeof last === "string") current.children[current.children.length - 1] = last + text;
    else current.children.push(text);
  };
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.on("closetag", () => {
    stack.pop();
  });

  parser.write(source).close();
  if (!root || stack.length !== 0) throw new Error("Incomplete XML document");
  return root;
}

// Strict namespace-aware XML 1.0 parser and serializer with DTDs/PIs refused and size/depth bounded.
export const Xml = { parse, escape, node, element };
