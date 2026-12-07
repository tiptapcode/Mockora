import Handlebars from 'handlebars';

const helpersRegistered = { current: false };

function randomInt(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function registerHelpers() {
  if (helpersRegistered.current) return;
  helpersRegistered.current = true;

  Handlebars.registerHelper('now', () => new Date().toISOString());
  Handlebars.registerHelper('dateTime', () => new Date().toISOString());
  Handlebars.registerHelper('timestamp', () => Date.now());
  Handlebars.registerHelper('uuid', () => crypto.randomUUID());
  Handlebars.registerHelper('guid', () => crypto.randomUUID());
  Handlebars.registerHelper('json', (value: unknown) =>
    new Handlebars.SafeString(JSON.stringify(value ?? null))
  );
  Handlebars.registerHelper('stringify', (value: unknown) =>
    JSON.stringify(value ?? null)
  );
  Handlebars.registerHelper('oneOf', (...args: unknown[]) => {
    const options = args.slice(0, -1);
    if (!options.length) return '';
    return options[randomInt(0, options.length - 1)];
  });
  Handlebars.registerHelper('someOf', (count: number, ...args: unknown[]) => {
    const options = args.slice(0, -1).map(String);
    const n = Math.max(0, Math.min(Number(count) || 0, options.length));
    const shuffled = [...options].sort(() => Math.random() - 0.5);
    return shuffled.slice(0, n).join(',');
  });
  Handlebars.registerHelper('int', (min: number, max: number) =>
    randomInt(Number(min) || 0, Number(max) || 100)
  );
  Handlebars.registerHelper('float', (min: number, max: number) => {
    const a = Number(min) || 0;
    const b = Number(max) || 1;
    return a + Math.random() * (b - a);
  });
  Handlebars.registerHelper('boolean', () => Math.random() > 0.5);
  const firstNames = [
    'Ada',
    'Alan',
    'Grace',
    'Katherine',
    'Linus',
    'Margaret',
    'Niels',
    'Sofia'
  ];
  const lastNames = [
    'Lovelace',
    'Turing',
    'Hopper',
    'Johnson',
    'Torvalds',
    'Hamilton',
    'Bohr',
    'Kovalevskaya'
  ];
  const cities = [
    'Jakarta',
    'Singapore',
    'Tokyo',
    'Berlin',
    'Nairobi',
    'São Paulo',
    'Toronto',
    'Lisbon'
  ];
  const companies = [
    'Acme',
    'Globex',
    'Initech',
    'Umbrella',
    'Hooli',
    'Stark Industries'
  ];
  const words = [
    'alpha',
    'bravo',
    'cascade',
    'delta',
    'ember',
    'flux',
    'grove',
    'harbor'
  ];

  Handlebars.registerHelper('faker', (type: string) => {
    const kind = String(type || 'lorem');
    const first = firstNames[randomInt(0, firstNames.length - 1)]!;
    const last = lastNames[randomInt(0, lastNames.length - 1)]!;
    switch (kind) {
      case 'firstName':
        return first;
      case 'lastName':
        return last;
      case 'name':
      case 'fullName':
        return `${first} ${last}`;
      case 'username':
        return `${first.toLowerCase()}.${last.toLowerCase()}${randomInt(1, 99)}`;
      case 'email':
        return `${first.toLowerCase()}.${last.toLowerCase()}${randomInt(1, 999)}@example.com`;
      case 'phone':
        return `+1-555-${String(randomInt(100, 999))}-${String(randomInt(1000, 9999))}`;
      case 'address':
        return `${randomInt(10, 9999)} ${last} St`;
      case 'city':
        return cities[randomInt(0, cities.length - 1)];
      case 'country':
        return ['Indonesia', 'Singapore', 'Japan', 'Germany', 'Kenya', 'Brazil'][
          randomInt(0, 5)
        ];
      case 'zipCode':
      case 'zip':
        return String(randomInt(10000, 99999));
      case 'company':
        return companies[randomInt(0, companies.length - 1)];
      case 'url':
        return `https://example.com/${words[randomInt(0, words.length - 1)]}`;
      case 'ipv4':
        return `${randomInt(1, 223)}.${randomInt(0, 255)}.${randomInt(0, 255)}.${randomInt(1, 254)}`;
      case 'mac':
        return Array.from({ length: 6 }, () =>
          randomInt(0, 255).toString(16).padStart(2, '0')
        ).join(':');
      case 'hexColor':
      case 'color':
        return `#${randomInt(0, 0xffffff).toString(16).padStart(6, '0')}`;
      case 'uuid':
      case 'guid':
        return crypto.randomUUID();
      case 'word':
        return words[randomInt(0, words.length - 1)];
      case 'sentence':
      case 'lorem':
        return `${words[randomInt(0, words.length - 1)]} ${words[randomInt(0, words.length - 1)]} ${words[randomInt(0, words.length - 1)]} ${words[randomInt(0, words.length - 1)]}.`;
      case 'paragraph':
        return Array.from({ length: 3 }, () =>
          `${words[randomInt(0, words.length - 1)]} ${words[randomInt(0, words.length - 1)]} ${words[randomInt(0, words.length - 1)]}.`
        ).join(' ');
      case 'boolean':
        return Math.random() > 0.5;
      case 'number':
      case 'int':
        return randomInt(0, 10_000);
      case 'float':
        return Number((Math.random() * 1000).toFixed(2));
      default:
        return `fake-${kind}-${crypto.randomUUID().slice(0, 8)}`;
    }
  });
  Handlebars.registerHelper('queryParam', function (this: any, name: string) {
    return this?.query?.[name] ?? '';
  });
  Handlebars.registerHelper('bodyParam', function (this: any, name: string) {
    const body = this?.body;
    if (body && typeof body === 'object') return (body as any)[name] ?? '';
    return '';
  });
  Handlebars.registerHelper('header', function (this: any, name: string) {
    const headers = this?.headers ?? {};
    const found = Object.entries(headers).find(
      ([k]) => k.toLowerCase() === String(name).toLowerCase()
    );
    return found?.[1] ?? '';
  });
  Handlebars.registerHelper('urlParam', function (this: any, name: string) {
    return this?.params?.[name] ?? '';
  });
  Handlebars.registerHelper('data', function (this: any, bucketId: string, path?: string) {
    let value = this?.data?.[bucketId];
    if (path && typeof path === 'string' && value && typeof value === 'object') {
      for (const part of path.split('.')) {
        value = (value as any)?.[part];
      }
    }
    return new Handlebars.SafeString(JSON.stringify(value ?? null));
  });
  Handlebars.registerHelper('newline', () => '\n');
  Handlebars.registerHelper('eq', (a: unknown, b: unknown) => a == b);
  Handlebars.registerHelper('gt', (a: number, b: number) => Number(a) > Number(b));
  Handlebars.registerHelper('lt', (a: number, b: number) => Number(a) < Number(b));
}

export function renderTemplate(
  template: string,
  context: Record<string, unknown>
): string {
  registerHelpers();
  try {
    return Handlebars.compile(template, { noEscape: true })(context);
  } catch {
    return template;
  }
}
