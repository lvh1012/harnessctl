import * as jsonc from 'jsonc-parser';
import * as TOML from 'smol-toml';
import YAML from 'yaml';
import type { StructuredFormat } from '../types/adapter';
import { sha256 } from './paths';

export function toJsonPointer(segments: string[]): string {
  return (
    '/' +
    segments
      .map((s) => s.replace(/~/g, '~0').replace(/\//g, '~1'))
      .join('/')
  );
}

export function fromJsonPointer(pointer: string): string[] {
  if (!pointer.startsWith('/')) {
    return [pointer];
  }
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((v) => v !== undefined)
      .map((v) => stripUndefinedDeep(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',') +
    '}'
  );
}

function getAtPath(root: Record<string, unknown>, segments: string[]): unknown {
  let curr: unknown = root;
  for (const seg of segments) {
    if (!curr || typeof curr !== 'object' || Array.isArray(curr)) {
      return undefined;
    }
    curr = (curr as Record<string, unknown>)[seg];
  }
  return curr;
}

function setAtPath(root: Record<string, unknown>, segments: string[], value: unknown): void {
  if (segments.length === 0) return;
  let curr: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const next = curr[seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      curr[seg] = {};
    }
    curr = curr[seg] as Record<string, unknown>;
  }
  const last = segments[segments.length - 1]!;
  curr[last] = structuredClone(value);
}

function deleteAtPath(root: Record<string, unknown>, segments: string[]): boolean {
  if (segments.length === 0) return false;
  let curr: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const next = curr[seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      return false;
    }
    curr = next as Record<string, unknown>;
  }
  const last = segments[segments.length - 1]!;
  if (last in curr) {
    delete curr[last];
    return true;
  }
  return false;
}

export function parseStructured(raw: string | null, format: StructuredFormat): Record<string, unknown> {
  if (!raw || !raw.trim()) {
    return {};
  }
  if (format === 'json') {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }
  if (format === 'jsonc') {
    const errors: jsonc.ParseError[] = [];
    const parsed = jsonc.parse(raw, errors);
    if (errors.length > 0) {
      throw new Error(`Invalid JSONC content (${errors.length} parse error(s)).`);
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }
  if (format === 'toml') {
    const parsed = TOML.parse(raw);
    return parsed as Record<string, unknown>;
  }
  const parsed = YAML.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function serializeStructured(
  obj: Record<string, unknown>,
  format: StructuredFormat,
): string {
  const clean = stripUndefinedDeep(obj);
  if (format === 'json' || format === 'jsonc') {
    return JSON.stringify(clean, null, 2) + '\n';
  }
  if (format === 'toml') {
    const str = TOML.stringify(clean as Record<string, TOML.TomlPrimitive>);
    return str.endsWith('\n') ? str : str + '\n';
  }
  return YAML.stringify(clean);
}

export function computeManagedSliceHash(
  doc: Record<string, unknown>,
  managedPointers: string[],
): string {
  const slice: Record<string, unknown> = {};
  for (const ptr of [...managedPointers].sort()) {
    const val = getAtPath(doc, fromJsonPointer(ptr));
    if (val !== undefined) {
      slice[ptr] = stripUndefinedDeep(val);
    }
  }
  return sha256(stableStringify(slice));
}

export interface SmartMergeInput {
  existingRaw: string | null;
  format: StructuredFormat;
  managedPaths: Record<string, unknown>;
  previousManagedPointers: string[];
}

export interface SmartMergeResult {
  nextContent: string;
  nextManagedPointers: string[];
  currentManagedSha256: string;
  nextManagedSha256: string;
  nextFileSha256: string;
  prunedPointers: string[];
  changed: boolean;
}

export function computeSmartMerge(input: SmartMergeInput): SmartMergeResult {
  const { existingRaw, format, managedPaths, previousManagedPointers } = input;
  const baseObj = parseStructured(existingRaw, format);

  const currentManagedSha256 = computeManagedSliceHash(baseObj, previousManagedPointers);

  const nextManagedPointers = Object.keys(managedPaths).sort();
  const nextPointerSet = new Set(nextManagedPointers);
  const prunedPointers = previousManagedPointers
    .filter((ptr) => !nextPointerSet.has(ptr))
    .sort();

  let nextContent: string;

  if (format === 'jsonc' && existingRaw && existingRaw.trim().length > 0) {
    // Use jsonc-parser edits to preserve existing comments & formatting
    let text = existingRaw;
    const formattingOptions: jsonc.FormattingOptions = {
      tabSize: 2,
      insertSpaces: true,
      eol: '\n',
    };
    for (const ptr of prunedPointers) {
      const edits = jsonc.modify(text, fromJsonPointer(ptr), undefined, { formattingOptions });
      text = jsonc.applyEdits(text, edits);
    }
    for (const ptr of nextManagedPointers) {
      const cleanVal = stripUndefinedDeep(managedPaths[ptr]);
      const edits = jsonc.modify(text, fromJsonPointer(ptr), cleanVal, { formattingOptions });
      text = jsonc.applyEdits(text, edits);
    }
    nextContent = text.endsWith('\n') ? text : text + '\n';
  } else {
    const mergedObj = structuredClone(baseObj);
    for (const ptr of prunedPointers) {
      deleteAtPath(mergedObj, fromJsonPointer(ptr));
    }
    for (const ptr of nextManagedPointers) {
      const cleanVal = stripUndefinedDeep(managedPaths[ptr]);
      setAtPath(mergedObj, fromJsonPointer(ptr), cleanVal);
    }
    nextContent = serializeStructured(mergedObj, format);
  }

  const nextParsed = parseStructured(nextContent, format);
  const nextManagedSha256 = computeManagedSliceHash(nextParsed, nextManagedPointers);

  // Determine whether the harness-managed slice actually differs from disk.
  // If an agent reformats its own file or updates unmanaged runtime fields (like `numStartups`),
  // avoid gratuitously rewriting the file when all managed keys already match.
  const prevSortedPointers = [...previousManagedPointers].sort();
  const pointerSetChanged =
    prevSortedPointers.length !== nextManagedPointers.length ||
    prevSortedPointers.some((ptr, idx) => ptr !== nextManagedPointers[idx]);

  const currentNextSliceHash = computeManagedSliceHash(baseObj, nextManagedPointers);
  const managedChanged =
    existingRaw === null ||
    prunedPointers.length > 0 ||
    currentNextSliceHash !== nextManagedSha256;

  const finalContent = managedChanged ? nextContent : existingRaw;
  const nextFileSha256 = sha256(finalContent);

  return {
    nextContent: finalContent,
    nextManagedPointers,
    currentManagedSha256,
    nextManagedSha256,
    nextFileSha256,
    prunedPointers,
    changed: managedChanged || (existingRaw === null && pointerSetChanged),
  };
}
