import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { randomUUID } from 'crypto';

export function ensureParent(path: string, mode?: number): void {
  mkdirSync(dirname(path), mode === undefined ? { recursive: true } : { recursive: true, mode });
}

export function readJsonFile<T>(path: string, fallback?: T): T {
  const hasFallback = arguments.length >= 2;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if (hasFallback) return fallback as T;
    throw error;
  }
}

export function writeJsonAtomic(
  path: string,
  value: unknown,
  options?: { mode?: number; dirMode?: number; compact?: boolean },
): void {
  ensureParent(path, options?.dirMode);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const serialized = options?.compact ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(temporary, serialized, {
      encoding: 'utf8',
      flag: 'wx',
      ...(options?.mode === undefined ? {} : { mode: options.mode }),
    });
    if (options?.mode !== undefined) {
      try {
        chmodSync(temporary, options.mode);
      } catch {
        /* best effort on Windows or restricted filesystems */
      }
    }
    renameSync(temporary, path);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* preserve original write failure */ }
    throw error;
  }
}

export function appendJsonLine(path: string, value: unknown): void {
  ensureParent(path);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, 'a');
    writeFileSync(descriptor, `${JSON.stringify(value)}\n`, 'utf8');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function removeFile(path: string): void {
  rmSync(path, { force: true });
}

export function sanitizeFileComponent(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}
