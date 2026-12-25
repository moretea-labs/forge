import { describe, expect, test } from 'bun:test';
import { isAllowedAppleUploadUrl } from '../../src/runtime/plugins/app-store-connect/media-upload';

describe('isAllowedAppleUploadUrl', () => {
  test('accepts canonical HTTPS Apple upload hosts', () => {
    expect(isAllowedAppleUploadUrl('https://apple.com/upload')).toBe(true);
    expect(isAllowedAppleUploadUrl('https://northamerica-1.object-storage.apple.com/part-1')).toBe(true);
    expect(isAllowedAppleUploadUrl('https://UPLOAD.APPLE.COM/part-1')).toBe(true);
  });

  test('rejects non-HTTPS, credentials, spoofed suffixes, and malformed dot boundaries', () => {
    for (const url of [
      'http://northamerica-1.object-storage.apple.com/part-1',
      'https://user:pass@northamerica-1.object-storage.apple.com/part-1',
      'https://.apple.com/part-1',
      'https://..apple.com/part-1',
      'https://sub..apple.com/part-1',
      'https://apple.com./part-1',
      'https://northamerica-1.object-storage.apple.com./part-1',
      'https://evil-apple.com/part-1',
      'https://apple.com.attacker.example/part-1',
      'https://apple.com:8443/upload',
      'https://northamerica-1.object-storage.apple.com:80/part-1',
      'https://bucket.s3.amazonaws.com/part-1',
      'not-a-url',
    ]) {
      expect(isAllowedAppleUploadUrl(url)).toBe(false);
    }
  });
});
