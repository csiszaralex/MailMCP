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
