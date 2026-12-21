import { describe, expect, test } from 'bun:test';
import { describeConsoleError } from '../../src/cli/local-bridge/facade-api';

describe('console i18n key protocol', () => {
  test('describeConsoleError emits stable titleKey, explanationKey, and bounded detailText', () => {
    const err = describeConsoleError('controller_unavailable', '  socket ECONNREFUSED  ');
    expect(err.errorClass).toBe('controller_unavailable');
    expect(err.titleKey).toBe('console.error.controller_unavailable.title');
    expect(err.explanationKey).toBe('console.error.controller_unavailable.explanation');
    expect(err.detailText).toBe('socket ECONNREFUSED');
    expect(err.explanation).toContain('socket ECONNREFUSED');
    expect(err.nextActionKeys).toEqual(err.nextActions.map((_, i) => `console.error.controller_unavailable.nextAction.${i}`));
  });

  test('describeConsoleError normalizes unknown errorClass to unknown_failure keys', () => {
    const err = describeConsoleError('nonexistent_error_code' as never, 'undefined');
    expect(err.titleKey).toBe('console.error.unknown_failure.title');
    expect(err.explanationKey).toBe('console.error.unknown_failure.explanation');
    expect(err.detailText).toBeUndefined();
    expect(err.nextActionKeys).toEqual(err.nextActions.map((_, i) => `console.error.unknown_failure.nextAction.${i}`));
  });
});
