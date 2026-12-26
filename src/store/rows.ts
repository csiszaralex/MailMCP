import type { SQLOutputValue } from 'node:sqlite';

export type Row = Record<string, SQLOutputValue>;

function field(row: Row, name: string): SQLOutputValue {
  const value = row[name];
  if (value === undefined) throw new Error(`Store row has no column ${name}.`);
  return value;
}

export function text(row: Row, name: string): string {
  const value = field(row, name);
  if (typeof value !== 'string') throw new Error(`Store column ${name} is not text.`);
  return value;
}

export function textOrNull(row: Row, name: string): string | null {
  return field(row, name) === null ? null : text(row, name);
}

/** A text column that holds one of `values`. The error leaves the stored text out. */
export function oneOf<T extends string>(row: Row, name: string, values: readonly T[]): T {
  const value = text(row, name);
  const known = values.find((candidate) => candidate === value);
  if (known === undefined) throw new Error(`Store column ${name} has an unknown value.`);
  return known;
}

export function blob(row: Row, name: string): Uint8Array {
  const value = field(row, name);
  if (!(value instanceof Uint8Array)) throw new Error(`Store column ${name} is not a blob.`);
  return value;
}

export function int(row: Row, name: string): number {
  const value = field(row, name);
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`Store column ${name} is not an integer.`);
  }
  return value;
}

export function intOrNull(row: Row, name: string): number | null {
  return field(row, name) === null ? null : int(row, name);
}

/** True if the statement changed exactly one row. */
export function changedOne(result: { changes: number | bigint }): boolean {
  return Number(result.changes) === 1;
}
