# Response body format

Each static response has a **body format**: JSON, XML, HTML, YAML, JavaScript or Raw. The format controls how the Studio edits the body. It never changes what the mock sends.

## In the Studio

Open a route, pick a response in **Static + templating** mode, and use the **Body** tab. The **Headers (n)** tab next to it holds the response headers.

| Control | What it does |
| --- | --- |
| Format menu (e.g. `{ } JSON ▾`) | Picks JSON, XML, HTML, YAML, JavaScript or, below the divider, Raw. The current format is checked. Syntax highlighting follows the format. |
| **Beautify** | Re-indents JSON, XML, HTML and YAML. Template tags, key order and number spelling are kept exactly. An invalid body is left alone and the error is shown. |
| **Preview** | HTML renders in a sandboxed frame. JSON, XML and YAML show pretty-printed and read-only. Not available for JavaScript or Raw. |

JSON, XML and YAML bodies are checked as you type. Errors show under the editor with a line and column. They never block **Save**, because a templated body can be valid once rendered even when the raw template is not. Template tags such as `{{now}}` or `{{data "users"}}` are not reported as errors.

### Content-Type

Picking a format checks the response's `Content-Type` header:

- **Unset:** the Studio offers to add the matching type.
- **Different** (for example `application/json` while picking XML): it offers to change it.
- **Already suitable** (parameters such as `; charset=utf-8` are fine): nothing is shown.

The header only changes when you click **Add header** or **Change header**. **Keep current** dismisses the offer. The header is never rewritten on its own.

| Format | Offered Content-Type |
| --- | --- |
| JSON | `application/json` |
| XML | `application/xml` |
| HTML | `text/html` |
| YAML | `application/yaml` |
| JavaScript | `application/javascript` |
| Raw | `text/plain` |

### Keyboard

- Format menu: **↓**/**↑** on the button opens it with focus on the current format. In the menu, **↑**/**↓** move (wrapping), **Home**/**End** jump, **Enter**/**Space** pick, **Esc** closes and returns focus to the button, and **Tab** closes.
- Body/Headers tabs: **←**/**→** switch tabs, **Home**/**End** jump to the first or last.
- Preview is a toggle button (`aria-pressed`). The read-only preview is focusable so it can be scrolled with the keyboard.

### Preview safety

The HTML preview is an `<iframe sandbox="" srcdoc="…">` with `referrerpolicy="no-referrer"`. The empty sandbox turns everything off: no scripts, no same-origin access, no forms, popups or top navigation. Template tags are shown as typed, not rendered.

## Data model

`RouteResponse.bodyFormat` is one of `json | xml | html | yaml | javascript | raw`:

```json
{
  "statusCode": 429,
  "headers": [{ "key": "Content-Type", "value": "application/json" }],
  "body": "{\n  \"error\": \"rateLimited\"\n}",
  "bodyFormat": "json"
}
```

- **Existing data** without the field gets it from the `Content-Type` header when it is loaded: `*/json` and `+json` give json, `*/xml` and `+xml` give xml, `text/html` and `application/xhtml+xml` give html, the YAML types and `+yaml` give yaml, the JavaScript types give javascript, and anything else, or no header, gives raw. The same happens to unknown values.
- Writes go through the normal versioned route endpoints (`POST /api/environments/:id/routes`, `PUT …/routes/:routeId`), so `If-Match` is required as for any other route change. Clients that don't send `bodyFormat` keep working: it is inferred.

## Runtime

The runtime ignores `bodyFormat`. A static body is rendered (templates) and sent exactly as written, whitespace included, with the `Content-Type` you set. JSON bodies are still parsed for the request log.

## Headers table

The **Headers** tab (and the headers field on non-static modes) is a table with one row per header: an on/off checkbox, **Key**, **Value** and **Description**.

- An empty row is always at the bottom. Typing in it adds a header.
- Each row has a delete button (`Delete <key>`). Focus moves to the next row.
- **Key** suggests standard header names as you type. Use ↑/↓ to move, Enter or Tab to pick, and Esc to close.
- An unchecked row is **saved but not sent**. The runtime, the Content-Type offer and body-format inference all ignore it.
- The tab label shows the number of enabled headers, e.g. `Headers 2`.

**Header values are sent literally.** Templates (`{{...}}`) are rendered in response **bodies** only. A header value such as `X-Id: {{uuid}}` goes out as that exact text. Put anything dynamic in the body, or in a script or handler response.

Stored shape: `{ key, value, enabled?, description? }`. `enabled` is only stored when it is `false`, and `description` only when it is non-empty, so existing data is unchanged. On every write and load, `normalizeHeaders` also accepts a `{ "Name": "value" }` record or `Key: Value` lines, as older clients may send them, and converts them to rows.

## OpenAPI import

**Import OpenAPI** builds one response per operation and status code, with a real body:

1. An `example` or `examples` value from the spec, for the media type, a `$ref`'d example or Swagger 2 `examples[mime]`.
2. Otherwise, a sample generated from the schema. The generator follows `$ref` and merges `allOf`. It takes the first non-null `oneOf`/`anyOf` branch. It skips `writeOnly` properties, stops at depth 8 and omits a property that would recurse into itself. Values are realistic and always the same for the same spec, with no randomness. For each scalar the order is: `example`, `default`, `enum` (first value), `const`; then `format` (date-time, date, email, uuid, uri, ipv4, …); then the property name; then a neutral fallback.
   - Names: `id`, `uuid` and `*_id` give a stable UUID per field; `name`, `first_name`, `username`, `email`, `url` / `*_url`, `avatar`, `slug`, `title`, `description`, `message`, `detail`, `type`, `status`, `created_on` / `*_at` / `*_date`, `country`, `currency`, `version` and a few more give matching text. Integers: `id` and `page` give 1, `page_size` / `limit` give 10, `count`, `size` and `total` give 3, `*_at` gives an epoch time. All of them are held to `minimum`, `maximum`, `minLength` and `maxLength`.
   - A property named by a discriminator (`discriminator.propertyName` in OpenAPI 3, `discriminator: type` in Swagger 2) gets its mapping key, else the schema's name, so an `Account` has `"type": "Account"`.
   - An array item uses the singular of the array's name (`emails` gives `user@example.com`). Anything else becomes `Example <name>` (`Example mystery field`), or `example` with no name.
3. Otherwise there is nothing to build a body from, and the rule is:
   - **No content declared on a 201, 202 or 3xx response, or on any HEAD response:** an empty body with no Content-Type. This is what the spec describes, and it counts in `empty`, not in `placeholders`.
   - **Anything else** (200, 4xx, 5xx, `default`, or a media type listed without a schema or example): a body that can't be mistaken for data, `{"_mockora": "placeholder", "reason": "spec has no example or schema for <status>"}`, labelled `<status> placeholder (no schema in spec)` and listed in the summary as `METHOD /path status`.

   In the route list, a route with a placeholder response shows a small `TBD` marker with the tooltip "Response body not in spec — fill it in". It disappears once the body is edited.

`Content-Type` comes from the chosen media type: `application/json` first, then any `+json`, then the first listed. `bodyFormat` matches it, and XML and YAML bodies are serialized in that format. 204, 205 and 304 responses always get an empty body and no Content-Type. `2XX` becomes 200. `default` becomes 500 when other statuses exist, and 200 otherwise. The first 2xx response is the route's default. OpenAPI 3.0, 3.1 and Swagger 2 (`produces`, `definitions`, `basePath`) are supported.

**Try it request sample.** For operations with a request body (`requestBody` in OpenAPI 3, or an `in: body` parameter with `consumes` in Swagger 2), the import also stores `route.requestSample = { contentType, body }`. It uses the example first, then the schema sampler, and is never generated for GET, HEAD, DELETE or OPTIONS. The mock itself never reads it. The **Try it** panel prefills its body and Content-Type from it, and fills path parameters (`{id}`, `:id`, and custom verbs like `/keys/{keyPairId}:disable`) from a matching top-level field of the sample, or asks for them. Try it never sends a literal `{id}`: Send stays disabled until every required parameter has a value. Without a sample, and for GET, HEAD and DELETE, the body starts empty. Switching routes resets the draft, and edits on the same route are kept. Content-Type is only sent with a non-empty body. Routes saved before this change have no sample and still load.

The API returns the summary in the `X-Mockora-Import-Summary` header as JSON, with spec version, routes, responses, fromExample, fromSchema, empty, placeholders and requestSamples. The Studio shows it under the import box.

## Field help and theming

Long explanations next to fields (traffic modes, secret redaction, journal, script and forward-mutate modes, sandbox, SSE, callbacks, OpenAPI, API keys and tokens, audit) now sit behind an ⓘ button. The tooltip opens on hover, keyboard focus or click, and closes on Esc or blur. It is linked with `aria-describedby`. Text inputs, textareas and selects use the theme tokens (`--input-fill`, `--ink`, `--line`, `--muted`) in both light and dark mode.
