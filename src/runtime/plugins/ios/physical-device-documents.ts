import { createHash, randomUUID } from 'crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { readJsonFile, writeJsonAtomic } from '../../shared/json-files';
import { AssistantPluginError } from '../errors';
import type { InteractionSessionRecord } from '../interaction-session';
import type { AssistantPluginActionExecutionInput } from '../types';
import {
  hasPdfEofMarkerAtTail,
  pngDisplayGeometry,
  requireAppDocumentPath,
  requireBundleId,
} from './physical-device-validation';
import {
  artifactDir,
  MAX_DOCUMENT_INDEX_BYTES,
  MAX_EXPORTED_DOCUMENT_BYTES,
  objectValue,
  type PhysicalSessionState,
  runCoreJson,
  stringField,
  timestamp,
} from './physical-device-runtime';

export async function executePhysicalDeviceDocumentsList(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
): Promise<Record<string, unknown>> {
  if (requireBundleId(input.args.bundle_id) !== state.bundleId) {
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_TARGET_MISMATCH',
      'Document consent does not match the exact app session.',
      { retryable: false },
    );
  }
  if (!state.device.connected) {
    throw new AssistantPluginError('IOS_DEVICE_NOT_CONNECTED', 'Exact iPhone is not connected.', {
      retryable: true,
    });
  }
  let response: Record<string, unknown>;
  try {
    response = await runCoreJson(
      input,
      [
        'device',
        'info',
        'files',
        '--device',
        state.device.identifier,
        '--domain-type',
        'appDataContainer',
        '--domain-identifier',
        state.bundleId,
        '--subdirectory',
        'Documents',
        '--no-recurse',
      ],
      'IOS_DEVICE_DOCUMENT_LIST_FAILED',
      60_000,
    );
  } catch (error) {
    // CoreDevice's raw errors may contain private document names or paths.
    // Keep the stable failure code, not stderr, stdout or command arguments.
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_LIST_UNVERIFIED',
      'The selected app document listing could not be verified.',
      {
        retryable: false,
        details: {
          causeCode: error instanceof AssistantPluginError ? error.code : 'COREDEVICE_LIST_FAILURE',
        },
      },
    );
  }
  const result = objectValue(response.result);
  const entries = Array.isArray(result.files)
    ? result.files
    : Array.isArray(result.entries)
      ? result.entries
      : undefined;
  if (!entries) {
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_LIST_SCHEMA_UNKNOWN',
      'CoreDevice did not return a recognized file listing; no documents were verified.',
      { retryable: false },
    );
  }
  // A recognized top-level array with unrecognized row fields is not an
  // empty directory. Reject it rather than falsely reporting no documents.
  const listedNames = entries.map((entry) =>
    typeof entry === 'string'
      ? entry
      : (stringField(objectValue(entry), 'name') ?? stringField(objectValue(entry), 'fileName')),
  );
  if (listedNames.some((name) => typeof name !== 'string' || !name.trim())) {
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_LIST_SCHEMA_UNKNOWN',
      'CoreDevice returned file entries without recognizable names; document presence is unverified.',
      { retryable: false },
    );
  }
  const names = (listedNames as string[])
    .filter((name) => !name.includes('/') && !name.includes('\\') && /\.(?:pdf|png|jpe?g|heic)$/i.test(name))
    .slice(0, 100);
  return {
    provider: 'coredevice',
    deviceUnmodified: true,
    interactionId: record.interactionId,
    bundleId: state.bundleId,
    domain: 'appDataContainer/Documents',
    names,
    truncated: entries.length > 100,
  };
}

export async function executePhysicalDeviceDocumentExport(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
): Promise<Record<string, unknown>> {
  if (requireBundleId(input.args.bundle_id) !== state.bundleId) {
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_TARGET_MISMATCH',
      'Document consent does not match the exact app session.',
      { retryable: false },
    );
  }
  if (!state.device.connected) {
    throw new AssistantPluginError('IOS_DEVICE_NOT_CONNECTED', 'Exact iPhone is not connected.', {
      retryable: true,
    });
  }
  const path = requireAppDocumentPath(input.args.path);
  const dir = join(artifactDir(input, record.interactionId), 'private-documents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) {
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_ARTIFACT_INVALID',
      'The private document directory is not a regular directory.',
      { retryable: false },
    );
  }
  chmodSync(dir, 0o700);
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  const destination = join(dir, randomUUID() + ext);
  try {
    // Validate the existing manifest before copying anything from the
    // phone. Corrupt, oversized or foreign records cannot be overwritten.
    const indexPath = join(dir, 'index.json');
    let entries: Array<Record<string, unknown>> = [];
    if (existsSync(indexPath)) {
      const indexFile = lstatSync(indexPath);
      if (!indexFile.isFile() || indexFile.size <= 0 || indexFile.size > MAX_DOCUMENT_INDEX_BYTES) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_INDEX_INVALID',
          'The private document index is not a bounded regular file.',
          { retryable: false },
        );
      }
      const prior = readJsonFile<unknown>(indexPath);
      const index = objectValue(prior);
      const stored = index.entries;
      const validEntries =
        Array.isArray(stored) &&
        stored.length <= 500 &&
        stored.every((item) => {
          const row = objectValue(item);
          return (
            typeof row.exportedAt === 'string' &&
            !Number.isNaN(Date.parse(row.exportedAt)) &&
            typeof row.sourcePath === 'string' &&
            /^Documents\/[^/\\]+\.(?:pdf|png|jpe?g|heic)$/i.test(row.sourcePath) &&
            typeof row.artifactName === 'string' &&
            /^[a-f0-9-]{36}\.(?:pdf|png|jpe?g|heic)$/i.test(row.artifactName) &&
            typeof row.sha256 === 'string' &&
            /^[a-f0-9]{64}$/.test(row.sha256) &&
            typeof row.bytes === 'number' &&
            Number.isSafeInteger(row.bytes) &&
            row.bytes > 0 &&
            row.bytes <= MAX_EXPORTED_DOCUMENT_BYTES
          );
        });
      if (
        index.schemaVersion !== 1 ||
        index.bundleId !== state.bundleId ||
        index.interactionId !== record.interactionId ||
        !validEntries
      ) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_INDEX_INVALID',
          'The private document index belongs to another session or is malformed.',
          { retryable: false },
        );
      }
      entries = stored as Array<Record<string, unknown>>;
    }
    if (entries.length >= 500) {
      throw new AssistantPluginError(
        'IOS_DEVICE_DOCUMENT_INDEX_FULL',
        'The private document index has reached its 500-item limit.',
        { retryable: false },
      );
    }
    await runCoreJson(
      input,
      [
        'device',
        'copy',
        'from',
        '--device',
        state.device.identifier,
        '--domain-type',
        'appDataContainer',
        '--domain-identifier',
        state.bundleId,
        '--source',
        path,
        '--destination',
        destination,
      ],
      'IOS_DEVICE_DOCUMENT_EXPORT_FAILED',
      90_000,
    );
    const file = lstatSync(destination);
    if (!file.isFile() || file.size <= 0 || file.size > MAX_EXPORTED_DOCUMENT_BYTES) {
      throw new AssistantPluginError(
        'IOS_DEVICE_DOCUMENT_EXPORT_INVALID',
        'Expected exactly one nonempty regular document of at most 20 MiB.',
        { retryable: false },
      );
    }
    chmodSync(destination, 0o600);
    const bytes = readFileSync(destination);
    // Validate more than magic bytes: a truncated CoreDevice copy must not
    // become a successful medical-document export or organized index entry.
    const isExpectedFormat =
      ext === '.pdf'
        ? bytes.subarray(0, 5).toString('ascii') === '%PDF-' && hasPdfEofMarkerAtTail(bytes)
        : ext === '.png'
          ? pngDisplayGeometry(bytes) !== undefined
          : ext === '.jpg' || ext === '.jpeg'
            ? bytes.length > 4 &&
              bytes.subarray(0, 3).toString('hex') === 'ffd8ff' &&
              bytes.subarray(-2).toString('hex') === 'ffd9'
            : ext === '.heic' &&
              bytes.length >= 16 &&
              bytes.subarray(4, 8).toString('ascii') === 'ftyp' &&
              /^(?:heic|heix|hevc|hevx|mif1|msf1)$/.test(bytes.subarray(8, 12).toString('ascii')) &&
              bytes.readUInt32BE(0) >= 16 &&
              bytes.readUInt32BE(0) <= bytes.length;
    if (!isExpectedFormat) {
      throw new AssistantPluginError(
        'IOS_DEVICE_DOCUMENT_FORMAT_INVALID',
        'Exported document framing is invalid or incomplete for the selected file type.',
        { retryable: false },
      );
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // One canonical export writer also maintains a bounded private index of
    // facts; medical meaning and cross-app classification stay with the model.
    const entry = {
      exportedAt: timestamp(),
      sourcePath: path,
      artifactName: destination.slice(dir.length + 1),
      sha256,
      bytes: file.size,
    };
    // Atomic rename is the last fallible operation before acknowledging the
    // export; a failed index update cannot produce a successful receipt.
    writeJsonAtomic(
      indexPath,
      {
        schemaVersion: 1,
        bundleId: state.bundleId,
        interactionId: record.interactionId,
        entries: [...entries, entry],
      },
      { mode: 0o600 },
    );
    return {
      provider: 'coredevice',
      deviceUnmodified: true,
      externallyUploaded: false,
      interactionId: record.interactionId,
      bundleId: state.bundleId,
      document: {
        domain: 'appDataContainer',
        sourcePath: path,
        localArtifact: destination,
        sha256,
        bytes: file.size,
      },
      organizedIndex: { localArtifact: indexPath, entryCount: entries.length + 1 },
    };
  } catch (error) {
    // Raw CoreDevice error details may contain sensitive document filenames.
    // Never expose those details or retry an unknown/partial copy.
    let cleanup = 'no_partial_artifact';
    if (existsSync(destination)) {
      try {
        unlinkSync(destination);
        cleanup = 'partial_artifact_deleted';
      } catch {
        cleanup = 'partial_artifact_cleanup_failed';
      }
    }
    throw new AssistantPluginError(
      'IOS_DEVICE_DOCUMENT_EXPORT_UNVERIFIED',
      'The selected document export was not verified. Input is not replayable.',
      {
        retryable: false,
        details: {
          causeCode: error instanceof AssistantPluginError ? error.code : 'FILE_VERIFICATION_FAILED',
          cleanup,
        },
      },
    );
  }
}
