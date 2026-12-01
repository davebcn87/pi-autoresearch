// Reads the values TLC prints (records, sequences, strings, booleans, naturals) as JavaScript values.

export function parseTlaValues(text) {
  const reader = new Reader(text);
  const values = [];
  while (reader.more()) values.push(reader.value());
  return values;
}

class Reader {
  constructor(text) {
    this.text = text;
    this.at = 0;
  }

  more() {
    this.skipSpace();
    return this.at < this.text.length;
  }

  value() {
    this.skipSpace();
    if (this.take("<<")) return this.listUntil(">>", () => this.value());
    if (this.take("[")) return Object.fromEntries(this.listUntil("]", () => this.field()));
    if (this.text[this.at] === '"') return this.string();
    if (this.take("TRUE")) return true;
    if (this.take("FALSE")) return false;
    return this.natural();
  }

  field() {
    this.skipSpace();
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.at, this.at + 80));
    if (!name) this.fail("a field name");
    this.at += name[0].length;
    this.expect("|->");
    return [name[0], this.value()];
  }

  listUntil(close, item) {
    const items = [];
    this.skipSpace();
    if (this.take(close)) return items;
    do items.push(item());
    while (this.takeAfterSpace(","));
    this.expect(close);
    return items;
  }

  string() {
    let end = this.at + 1;
    while (this.text[end] !== '"') end += this.text[end] === "\\" ? 2 : 1;
    const literal = this.text.slice(this.at, end + 1);
    this.at = end + 1;
    return JSON.parse(literal);
  }

  natural() {
    const digits = /^\d+/.exec(this.text.slice(this.at, this.at + 20));
    if (!digits) this.fail("a value");
    this.at += digits[0].length;
    return Number(digits[0]);
  }

  take(token) {
    if (!this.text.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  takeAfterSpace(token) {
    this.skipSpace();
    return this.take(token);
  }

  expect(token) {
    if (!this.takeAfterSpace(token)) this.fail(`"${token}"`);
  }

  skipSpace() {
    while (this.at < this.text.length && /\s/.test(this.text[this.at])) this.at++;
  }

  fail(expected) {
    throw new Error(`expected ${expected} at ${this.at}: ${JSON.stringify(this.text.slice(this.at, this.at + 60))}`);
  }
}
