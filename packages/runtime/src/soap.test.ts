import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSampleSoapConfig } from '@mockora/shared';
import { extractSoapOperations, handleSoapRequest } from './soap.js';

describe('SOAP protocol', () => {
  it('extracts body operation name', () => {
    const names = extractSoapOperations(`<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <GetQuote><symbol>MOCK</symbol></GetQuote>
  </soap:Body>
</soap:Envelope>`);
    assert.deepEqual(names, ['GetQuote']);
  });

  it('returns mocked GetQuote response', () => {
    const config = createSampleSoapConfig({ enabled: true });
    const result = handleSoapRequest(config, {
      soapAction: 'GetQuote',
      bodyXml: `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body><GetQuote><symbol>MOCK</symbol></GetQuote></soap:Body>
</soap:Envelope>`
    });
    assert.equal(result.statusCode, 200);
    assert.match(result.body, /GetQuoteResponse/);
    assert.match(result.body, /42\.00/);
  });

  it('returns Fault when operation does not match', () => {
    const config = createSampleSoapConfig({ enabled: true });
    const result = handleSoapRequest(config, {
      soapAction: 'UnknownOp',
      bodyXml: `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body><UnknownOp/></soap:Body>
</soap:Envelope>`
    });
    assert.equal(result.statusCode, 500);
    assert.match(result.body, /Fault/);
  });
});
