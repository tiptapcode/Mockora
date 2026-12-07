import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  beautifyBody,
  canBeautify,
  canPreview,
  contentTypeOffer,
  indentMarkup,
  monacoLanguageFor,
  reindentJson,
  validateBody,
  validateJson,
  validateXml,
  validateYaml,
  withContentType
} from './body-format';

const g = globalThis as Record<string, unknown>;
let dom: JSDOM;
before(() => {
  dom = new JSDOM('');
  g.window = dom.window; // validateXml uses the DOMParser, as in the browser
});
after(() => dom.window.close());

describe('BF-2: editor language and actions per format', () => {
  it('maps formats to Monaco languages (raw is plain text)', () => {
    assert.equal(monacoLanguageFor('json'), 'json');
    assert.equal(monacoLanguageFor('xml'), 'xml');
    assert.equal(monacoLanguageFor('html'), 'html');
    assert.equal(monacoLanguageFor('yaml'), 'yaml');
    assert.equal(monacoLanguageFor('javascript'), 'javascript');
    assert.equal(monacoLanguageFor('raw'), 'plaintext');
  });
  it('beautify and preview exist for JSON, XML, HTML and YAML only', () => {
    for (const f of ['json', 'xml', 'html', 'yaml'] as const) {
      assert.equal(canBeautify(f), true);
      assert.equal(canPreview(f), true);
    }
    for (const f of ['javascript', 'raw'] as const) {
      assert.equal(canBeautify(f), false);
      assert.equal(canPreview(f), false);
    }
  });
});

describe('BF-2: validation (inline, never blocking)', () => {
  it('JSON: reports the line and column; template tags are not errors', () => {
    assert.equal(validateJson('{"a": {{data "users"}}, "b": "{{faker "email"}}"}'), null);
    const issue = validateJson('{\n  "a": 1,\n  "b" 2\n}');
    assert.ok(issue);
    assert.equal(issue.line, 3);
    assert.ok(issue.message.length > 0);
    assert.equal(validateJson('   '), null);
  });
  it('XML: well-formed passes, a mismatched tag reports its line', () => {
    assert.equal(validateXml('<?xml version="1.0"?>\n<a x="{{faker "email"}}"><b>1</b></a>'), null);
    const issue = validateXml('<a>\n<b></a>');
    assert.ok(issue);
    assert.equal(issue.line, 2);
  });
  it('YAML: a bad indent reports its line; template tags are not errors', () => {
    assert.equal(validateYaml('at: {{now}}\nlist:\n  - "{{uuid}}"\n'), null);
    const issue = validateYaml('a: 1\nb:\n  - x\n - y\n');
    assert.ok(issue);
    assert.equal(issue.line, 4);
  });
  it('HTML, JavaScript and Raw are not validated', () => {
    for (const f of ['html', 'javascript', 'raw'] as const) assert.equal(validateBody(f, '<<< {'), null);
  });
});

describe('BF-2: beautify', () => {
  it('JSON keeps big numbers, key order and template tags exactly', () => {
    const out = reindentJson('{"z":1,"n":12345678901234567890,"e":[],"o":{ },"t":{{data "users"}},"s":"a,b:{c}"}');
    assert.equal(
      out,
      '{\n  "z": 1,\n  "n": 12345678901234567890,\n  "e": [],\n  "o": {},\n  "t": {{data "users"}},\n  "s": "a,b:{c}"\n}'
    );
  });
  it('JSON: invalid input is left alone and the issue returned', () => {
    const r = beautifyBody('json', '{"a":}');
    assert.equal(r.ok, false);
  });
  it('XML: one element per line, short text inline, comments and PIs kept', () => {
    const r = beautifyBody('xml', '<?xml version="1.0"?><a><b>1</b><c><d/></c><!-- n --></a>');
    assert.deepEqual(r, {
      ok: true,
      text: '<?xml version="1.0"?>\n<a>\n  <b>1</b>\n  <c>\n    <d/>\n  </c>\n  <!-- n -->\n</a>'
    });
  });
  it('HTML: void elements do not nest; pre/script/style content is kept verbatim', () => {
    const out = indentMarkup('<div><br><pre>  a\n   b</pre><script>if (a<b) x()</script><p>Hi</p></div>', { html: true });
    assert.equal(
      out,
      '<div>\n  <br>\n  <pre>  a\n   b</pre>\n  <script>if (a<b) x()</script>\n  <p>Hi</p>\n</div>'
    );
  });
  it('YAML: re-indented with comments and template tags kept', () => {
    const r = beautifyBody('yaml', 'at:    {{now}}\nlist:\n    - x # first\n    - "{{faker "email"}}"\n');
    assert.ok(r.ok);
    assert.equal(r.text, 'at: {{now}}\nlist:\n  - x # first\n  - "{{faker "email"}}"\n');
  });
  it('JavaScript and Raw are returned unchanged', () => {
    assert.deepEqual(beautifyBody('raw', ' x '), { ok: true, text: ' x ' });
    assert.deepEqual(beautifyBody('javascript', 'a=1'), { ok: true, text: 'a=1' });
  });
});

describe('BF-4: Content-Type offer', () => {
  it('offers to add when unset, to replace when mismatched, nothing when it fits', () => {
    assert.deepEqual(contentTypeOffer([], 'xml'), { kind: 'add', suggested: 'application/xml' });
    assert.deepEqual(contentTypeOffer([{ key: 'content-type', value: 'application/json' }], 'yaml'), {
      kind: 'replace',
      current: 'application/json',
      suggested: 'application/yaml'
    });
    assert.equal(contentTypeOffer([{ key: 'Content-Type', value: 'text/html; charset=utf-8' }], 'html'), null);
    assert.deepEqual(contentTypeOffer([], 'raw'), { kind: 'add', suggested: 'text/plain' });
  });
  it('an accepted offer keeps position and key casing, drops duplicates, leaves other headers', () => {
    const out = withContentType(
      [
        { key: 'X-A', value: '1' },
        { key: 'content-type', value: 'application/json' },
        { key: 'X-B', value: '2' },
        { key: 'Content-Type', value: 'text/plain' }
      ],
      'application/xml'
    );
    assert.deepEqual(out, [
      { key: 'X-A', value: '1' },
      { key: 'content-type', value: 'application/xml' },
      { key: 'X-B', value: '2' }
    ]);
    assert.deepEqual(
      withContentType([{ key: 'Content-Type', value: 'text/plain', enabled: false }], 'text/html'),
      [
        { key: 'Content-Type', value: 'text/plain', enabled: false },
        { key: 'Content-Type', value: 'text/html' }
      ],
      'a disabled Content-Type row is left alone'
    );
    assert.deepEqual(withContentType([{ key: 'X-A', value: '1' }], 'text/html'), [
      { key: 'X-A', value: '1' },
      { key: 'Content-Type', value: 'text/html' }
    ]);
  });
});
