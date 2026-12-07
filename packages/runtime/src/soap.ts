import { XMLParser } from 'fast-xml-parser';
import type { SoapOperationMock, SoapProtocolConfig } from '@mockora/shared';

export interface SoapHttpResult {
  statusCode: number;
  body: string;
  contentType: string;
  matchedOperationId?: string;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  attributeNamePrefix: '@_'
});

function localName(key: string): string {
  const parts = key.split(':');
  return parts[parts.length - 1]!;
}

function findBodyChildren(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  const obj = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    const name = localName(key);
    if (name === 'Envelope' || name === 'Body' || name === 'Header') {
      findBodyChildren(value, out);
      continue;
    }
    // Direct children of Body are operations
    if (key && !key.startsWith('@_')) {
      // Heuristic: if parent path included Body we already recurse into Envelope/Body.
      // Collect element names that look like operations (not xml attrs).
      if (typeof value === 'object' || typeof value === 'string' || typeof value === 'number') {
        // Only push when we are under Body — detected by recursion order:
        // we recurse Envelope → Body → children. So when name is not Envelope/Body/Header,
        // it's an operation candidate when depth under Body.
        out.push(name);
      }
    }
    if (typeof value === 'object') findBodyChildren(value, out);
  }
  return out;
}

/** Extract SOAP body operation element local names from an envelope. */
export function extractSoapOperations(xml: string): string[] {
  try {
    const doc = parser.parse(xml);
    const names: string[] = [];
    const walk = (node: unknown, inBody: boolean) => {
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key.startsWith('@_')) continue;
        const name = localName(key);
        if (name === 'Body') {
          walk(value, true);
          continue;
        }
        if (inBody) {
          names.push(name);
          continue;
        }
        walk(value, inBody);
      }
    };
    walk(doc, false);
    return names;
  } catch {
    return [];
  }
}

export function matchSoapOperation(
  config: SoapProtocolConfig,
  opts: { soapAction?: string | null; bodyXml: string }
): SoapOperationMock | undefined {
  const enabled = config.operations.filter((op) => op.enabled !== false);
  if (!enabled.length) return undefined;

  const action = (opts.soapAction ?? '').replace(/"/g, '').trim();
  if (action) {
    const byAction = enabled.find(
      (op) =>
        (op.soapAction && op.soapAction === action) ||
        op.name === action ||
        action.endsWith(op.name) ||
        action.endsWith(`/${op.name}`)
    );
    if (byAction) return byAction;
  }

  const ops = extractSoapOperations(opts.bodyXml);
  for (const name of ops) {
    const hit = enabled.find((op) => op.name === name);
    if (hit) return hit;
  }

  // No silent fallback — unmatched operations return a SOAP Fault via caller
  return undefined;
}

export function handleSoapRequest(
  config: SoapProtocolConfig,
  opts: {
    soapAction?: string | null;
    bodyXml: string;
  }
): SoapHttpResult {
  const matched = matchSoapOperation(config, opts);
  if (!matched) {
    return {
      statusCode: 500,
      contentType: 'text/xml; charset=utf-8',
      body: `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <soap:Fault>
      <faultcode>soap:Server</faultcode>
      <faultstring>No SOAP operation mock matched</faultstring>
    </soap:Fault>
  </soap:Body>
</soap:Envelope>`
    };
  }

  let xml = matched.responseXml?.trim() || '';
  if (xml && !/<Envelope[\s>]/i.test(xml) && !/<soap:Envelope[\s>]/i.test(xml)) {
    xml = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
${xml}
  </soap:Body>
</soap:Envelope>`;
  }

  return {
    statusCode: matched.statusCode ?? 200,
    contentType: 'text/xml; charset=utf-8',
    body: xml,
    matchedOperationId: matched.id
  };
}
