# Route paths

A route path is literal text plus parameters. Mockora parses it once (in
`@mockora/shared`, `route-path.ts`) and compiles it for the HTTP router, so
characters that the router treats as syntax are always escaped in literal text.

| You write | Means |
| --- | --- |
| `/users/:id` | `id` is a parameter (one segment) |
| `/users/:id?` | the last segment is optional |
| `/users/{id}` | OpenAPI form of `:id` |
| `/keys/:keyId:disable` | `keyId` is a parameter; `:disable` is literal text (a custom verb) |
| `/v1/items:batchGet` | literal text |
| `/v1/{name=projects/*}` or `/v1/{+name}` | `name` matches one or more segments |
| `/files/*rest` | `rest` matches the rest of the path |
| `/a(b)/c!d/e+f` | literal text; `( ) [ ] ! + *` need no escaping |
| `/a/\:b` | `\` makes the next character literal |

Rules:

- `:` starts a parameter only at the start of a segment or after a non-word
  character such as `.` or `-`. After a letter, digit, `_` or another
  parameter it is literal, which is what Google-style APIs (`:disable`,
  `:batchGet`, `:get`) need.
- Two parameters need literal text between them (`/{a}{b}` is refused).
- A path cannot contain spaces, control characters, `#` or `?` (match query
  strings with rules).

## Validation

- Saving a route, saving an environment's routes, creating an environment and
  importing OpenAPI all check new or changed paths. A path the router cannot
  take is `400` with `reason: "invalid_route_path"`, `field: "path"`, and the
  route's `routeId`, `method` and `path`. Studio shows the message under the
  Path field, and checks as you type.
- Starting an environment never fails because of one route. A route whose path
  was saved before validation existed is left out and listed in the start
  response as `skippedRoutes` (`routeId`, `method`, `path`,
  `reason: "invalid_route_path"`, `message`); every other route serves. Studio
  shows the list in a notice.
