import { XMLParser, XMLValidator } from 'fast-xml-parser';

export interface XmlNode {
  name: string;
  namespace: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseScapXml(xml: string, maxBytes = 16 * 1024 * 1024): XmlNode {
  if (!xml || Buffer.byteLength(xml) > maxBytes) throw new Error('SCAP XML is empty or exceeds the size limit');
  if (/<!DOCTYPE|<!ENTITY|<\s*(?:\w+:)?include\b|<\s*(?:\w+:)?fallback\b/i.test(xml)) {
    throw new Error('SCAP XML must not contain DTDs, entities, or external includes');
  }
  if (XMLValidator.validate(xml) !== true) throw new Error('Malformed SCAP XML');
  const parsed: unknown = new XMLParser({
    preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '',
    processEntities: false, parseTagValue: false,
    trimValues: true,
  }).parse(xml);
  let count = 0;
  function nodes(value: unknown, depth: number, namespaces: Record<string, string> = {}): XmlNode[] {
    if (!Array.isArray(value) || depth > 80) throw new Error('Invalid or excessively nested SCAP XML');
    const result: XmlNode[] = [];
    for (const entry of value) {
      if (!record(entry)) throw new Error('Invalid SCAP XML node');
      for (const [name, content] of Object.entries(entry)) {
        if (name === ':@' || name === '#text' || name.startsWith('?') || name === '#comment') continue;
        if (++count > 300000) throw new Error('SCAP XML has too many elements');
        const attrs: Record<string, string> = {};
        const scope = { ...namespaces };
        if (record(entry[':@'])) {
          for (const [key, val] of Object.entries(entry[':@'])) {
            if (key === 'xmlns') scope[''] = String(val);
            else if (key.startsWith('xmlns:')) scope[key.slice(6)] = String(val);
            else {
              const local = key.split(':').pop()!;
              if (local in attrs) throw new Error('Ambiguous XML attributes');
              attrs[local] = String(val);
            }
          }
        }
        if (!Array.isArray(content)) throw new Error('Invalid SCAP XML children');
        const children = nodes(content, depth + 1, scope);
        const text = content.filter(record).map((child) =>
          typeof child['#text'] === 'string' ? child['#text'] : '',
        ).join('');
        const prefix = name.includes(':') ? name.split(':')[0] : '';
        if (prefix && !scope[prefix]) throw new Error('Undeclared XML namespace prefix');
        result.push({ name: name.split(':').pop()!, namespace: scope[prefix] ?? '', attrs, children, text });
      }
    }
    return result;
  }
  const roots = nodes(parsed, 0);
  if (roots.length !== 1) throw new Error('SCAP XML must have one root');
  return roots[0];
}

export function descendants(node: XmlNode, name: string): XmlNode[] {
  return node.children.flatMap((child) => [
    ...(child.name === name ? [child] : []), ...descendants(child, name),
  ]);
}

export function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((n) => n.name === name);
}
