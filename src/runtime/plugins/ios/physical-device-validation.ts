import { AssistantPluginError } from '../errors';

export const MAX_JSON_BYTES = 64 * 1024;
export const MAX_BATCH_STEPS = 20;
export const MAX_BATCH_WAIT_MS = 5_000;

export interface DisplayGeometry {
  width: number;
  height: number;
  pointScale?: number;
}

export function redacted(value: unknown, key = ''): unknown {
  if (/^(text|value|password|passcode|token|authorization|cookie)$/i.test(key)) return '<redacted>';
  if (Array.isArray(value)) return value.map((entry) => redacted(entry));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entry]) => [
        entryKey,
        redacted(entry, entryKey),
      ]),
    );
  }
  return value;
}

export function bounded(value: unknown): unknown {
  const safe = redacted(value);
  const text = JSON.stringify(safe);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= MAX_JSON_BYTES) return safe;
  return {
    truncated: true,
    byteLength: bytes,
    preview: Buffer.from(text, 'utf8').subarray(0, MAX_JSON_BYTES).toString('utf8'),
  };
}

export function requireString(value: unknown, name: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} is required.`, { retryable: false });
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} must be a finite number.`, {
    retryable: false,
  });
}

export function requireAppDocumentPath(value: unknown): string {
  const path = requireString(value, 'path');
  const parts = path.split('/');
  if (
    parts.length !== 2 ||
    parts[0] !== 'Documents' ||
    !/^[^\\/\p{Cc}]+\.(?:pdf|png|jpe?g|heic)$/iu.test(parts[1] ?? '') ||
    parts[1] === '.' ||
    parts[1] === '..' ||
    path.length > 512
  ) {
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_PATH_INVALID',
      'Provide one exact PDF/image filename immediately within the selected app Documents directory.',
      { retryable: false },
    );
  }
  return path;
}

/**
 * PDF EOF framing permits only NUL, TAB, LF, FF, CR and ASCII space
 * after %%EOF, matching the legacy validation byte for byte.
 */
export function hasPdfEofMarkerAtTail(bytes: Buffer): boolean {
  const tail = bytes.subarray(-2048);
  let end = tail.length;
  while (end > 0) {
    const byte = tail[end - 1]!;
    if (byte !== 0x00 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d && byte !== 0x20) break;
    end -= 1;
  }
  return end >= 5 && tail.subarray(end - 5, end).toString('latin1') === '%%EOF';
}

export function requireBundleId(value: unknown): string {
  const bundleId = requireString(value, 'bundle_id');
  if (
    !/^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(bundleId) ||
    !bundleId.includes('.') ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(bundleId)
  ) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'bundle_id must be an installed application bundle identifier, not a URL or deep link.',
      { retryable: false },
    );
  }
  return bundleId;
}

const PNG_CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return crc >>> 0;
});

export function pngDisplayGeometry(image: Buffer, pointScale?: number): DisplayGeometry | undefined {
  // No screenshot observation is issued until all PNG chunks have valid bounds
  // and CRCs; a plausible header/trailer alone is not a usable image.
  if (image.length < 57 || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return undefined;
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawImageData = false;
  while (offset + 12 <= image.length) {
    const length = image.readUInt32BE(offset);
    if (length > image.length - offset - 12) return undefined;
    const kind = image.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (!/^[A-Za-z]{4}$/.test(kind)) return undefined;
    let crc = 0xffffffff;
    for (let pos = offset + 4; pos < end; pos += 1) {
      crc = PNG_CRC_TABLE[(crc ^ image[pos]!) & 0xff]! ^ (crc >>> 8);
    }
    if ((crc ^ 0xffffffff) >>> 0 !== image.readUInt32BE(end)) return undefined;
    if (kind === 'IHDR') {
      if (offset !== 8 || length !== 13) return undefined;
      width = image.readUInt32BE(offset + 8);
      height = image.readUInt32BE(offset + 12);
      if (
        width <= 1 ||
        height <= 1 ||
        width > 10_000 ||
        height > 10_000 ||
        image[offset + 18] !== 0 ||
        image[offset + 19] !== 0 ||
        (image[offset + 20] ?? 2) > 1
      )
        return undefined;
    } else if (kind === 'IDAT') {
      if (!width || length === 0) return undefined;
      sawImageData = true;
    } else if (kind === 'IEND') {
      return sawImageData && length === 0 && end + 4 === image.length ? { width, height, pointScale } : undefined;
    }
    offset = end + 4;
  }
  return undefined;
}

export type PhysicalInputBatchKind = 'tap' | 'swipe' | 'type' | 'wait';

export interface PhysicalInputBatchStep {
  kind: PhysicalInputBatchKind;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
  text?: string;
  textMode?: 'auto' | 'keys' | 'pasteboard';
  replaceExisting?: boolean;
}

export function physicalInputBatchSteps(value: unknown): PhysicalInputBatchStep[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BATCH_STEPS) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `steps must contain between 1 and ${MAX_BATCH_STEPS} physical input steps.`,
      { retryable: false },
    );
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `steps[${index}] must be an object.`, {
        retryable: false,
      });
    }
    const row = entry as Record<string, unknown>;
    const kind = requireString(row.kind, `steps[${index}].kind`) as PhysicalInputBatchKind;
    if (!['tap', 'swipe', 'type', 'wait'].includes(kind)) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Unsupported steps[${index}].kind: ${kind}.`, {
        retryable: false,
      });
    }
    if (kind === 'tap') {
      return {
        kind,
        x: requireFiniteNumber(row.x, `steps[${index}].x`),
        y: requireFiniteNumber(row.y, `steps[${index}].y`),
      };
    }
    if (kind === 'swipe') {
      const durationMs =
        typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms)
          ? Math.max(80, Math.min(3_000, Math.trunc(row.duration_ms)))
          : 250;
      return {
        kind,
        x: requireFiniteNumber(row.x, `steps[${index}].x`),
        y: requireFiniteNumber(row.y, `steps[${index}].y`),
        toX: requireFiniteNumber(row.to_x, `steps[${index}].to_x`),
        toY: requireFiniteNumber(row.to_y, `steps[${index}].to_y`),
        durationMs,
      };
    }
    if (kind === 'type') {
      const textMode = optionalString(row.input_mode) ?? 'auto';
      if (!['auto', 'keys', 'pasteboard'].includes(textMode)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          `Unsupported steps[${index}].input_mode: ${textMode}.`,
          { retryable: false },
        );
      }
      const text = requireString(row.text, `steps[${index}].text`);
      if (text.length > 2048) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          `steps[${index}].text exceeds the 2048 character input limit.`,
          { retryable: false },
        );
      }
      if (textMode === 'keys' && [...text].some((character) => character.charCodeAt(0) > 0x7f)) {
        throw new AssistantPluginError(
          'IOS_HID_UNICODE_TEXT_UNSUPPORTED',
          `steps[${index}] requests keys mode for Unicode text; use auto or pasteboard mode.`,
          { retryable: false },
        );
      }
      return {
        kind,
        text,
        textMode: textMode as 'auto' | 'keys' | 'pasteboard',
        replaceExisting: row.replace_existing === true,
      };
    }
    const durationMs =
      typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms)
        ? Math.max(0, Math.min(MAX_BATCH_WAIT_MS, Math.trunc(row.duration_ms)))
        : 120;
    return { kind, durationMs };
  });
}

export function validatePhysicalInputBatchCoordinates(
  steps: PhysicalInputBatchStep[],
  display: DisplayGeometry | undefined,
): void {
  const touchSteps = steps.filter((step) => step.kind === 'tap' || step.kind === 'swipe');
  if (touchSteps.length === 0) return;
  if (!display) {
    throw new AssistantPluginError(
      'IOS_HID_DISPLAY_INVALID',
      'Physical input batch contains touch steps without usable display geometry.',
      { retryable: true },
    );
  }
  const points: Array<{ stepIndex: number; label: string; x: number | undefined; y: number | undefined }> = [];
  steps.forEach((step, stepIndex) => {
    if (step.kind === 'tap' || step.kind === 'swipe') points.push({ stepIndex, label: 'from', x: step.x, y: step.y });
    if (step.kind === 'swipe') points.push({ stepIndex, label: 'to', x: step.toX, y: step.toY });
  });
  for (const point of points) {
    if (
      point.x === undefined ||
      point.y === undefined ||
      point.x < 0 ||
      point.y < 0 ||
      point.x > display.width - 1 ||
      point.y > display.height - 1
    ) {
      throw new AssistantPluginError(
        'IOS_HID_COORDINATE_OUT_OF_BOUNDS',
        `steps[${point.stepIndex}] ${point.label} coordinate is outside the current CoreDevice display.`,
        {
          retryable: false,
          details: {
            stepIndex: point.stepIndex,
            label: point.label,
            x: point.x,
            y: point.y,
            width: display.width,
            height: display.height,
            mutationDispatched: false,
          },
        },
      );
    }
  }
}
