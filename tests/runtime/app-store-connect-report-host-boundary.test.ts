import { describe, expect, test } from 'bun:test';
import { isAllowedAppleReportDownloadUrl } from '../../src/runtime/plugins/app-store-connect/reports-and-readiness';

describe('isAllowedAppleReportDownloadUrl', () => {
  test('accepts canonical HTTPS Apple and S3 report hosts', () => {
    expect(isAllowedAppleReportDownloadUrl('https://api.appstoreconnect.apple.com/v1/salesReports')).toBe(true);
    expect(isAllowedAppleReportDownloadUrl('https://analytics-segments.apple.com/data.gz')).toBe(true);
    expect(isAllowedAppleReportDownloadUrl('https://apple-analytics.s3.amazonaws.com/segment.gz')).toBe(true);
  });

  test('rejects non-HTTPS, credentials, spoofed suffixes, and malformed dot boundaries', () => {
    for (const url of [
      'http://api.appstoreconnect.apple.com/v1/salesReports',
      'https://user:pass@api.appstoreconnect.apple.com/v1/salesReports',
      'https://apple.com/report.gz',
      'https://.apple.com/report.gz',
      'https://..apple.com/report.gz',
      'https://sub..apple.com/report.gz',
      'https://api.appstoreconnect.apple.com./v1/salesReports',
      'https://analytics-segments.apple.com./data.gz',
      'https://.amazonaws.com/segment.gz',
      'https://bucket.s3.amazonaws.com./segment.gz',
      'https://evil-apple.com/report.gz',
      'https://apple.com.attacker.example/report.gz',
      'https://api.appstoreconnect.apple.com:8443/v1/salesReports',
      'https://analytics-segments.apple.com:80/data.gz',
      'https://apple-analytics.s3.amazonaws.com:8443/segment.gz',
      'https://evil-amazonaws.com/segment.gz',
      'not-a-url',
    ]) {
      expect(isAllowedAppleReportDownloadUrl(url)).toBe(false);
    }
  });
});
