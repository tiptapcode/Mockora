/** Express 5 types params as string | string[] — normalize to a single string. */
export function param(
  value: string | string[] | undefined,
  name = 'param'
): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  throw Object.assign(new Error(`Missing route param: ${name}`), { status: 400 });
}
