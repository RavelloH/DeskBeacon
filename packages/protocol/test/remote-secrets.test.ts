import { describe, expect, it } from 'vitest';
import { RemoteSecretFilter, redactRemoteSecrets } from '../src/remote-secrets.js';

describe('remote transfer credential redaction', () => {
  const samples = [
    'before https://test-account.r2.cloudflarestorage.com/bucket/key?X-Amz-Signature=PRIVATE-CANARY after\n',
    'before X-Amz-Signature=PRIVATE-CANARY after\n',
    'before X-Amz-Security-Token: PRIVATE-CANARY after\n',
    'before "X-Amz-Signature": "PRIVATE-CANARY" after\n',
  ];
  it('removes the complete credentials in text and at every split point', () => {
    for (const source of samples) {
      const expected = redactRemoteSecrets(source);
      expect(expected).not.toContain('PRIVATE-CANARY');
      expect(expected).not.toContain('X-Amz');
      expect(expected).toContain('after');
      for (let offset = 0; offset < source.length; offset++) {
        const filter = new RemoteSecretFilter();
        const first = filter.write(source.slice(0, offset));
        const restored = new RemoteSecretFilter(filter.state());
        expect(first + restored.write(source.slice(offset), true)).toBe(expected);
      }
    }
  });

  it('preserves ordinary output and incomplete harmless marker prefixes at EOF', () => {
    for (const source of ['普通文字\nhttps://example.test/path?key=value\n', 'output x', 'path https://']) {
      const filter = new RemoteSecretFilter();
      let actual = '';
      for (const character of source) actual += filter.write(character);
      actual += filter.write('', true);
      expect(actual).toBe(source);
    }
  });
});
