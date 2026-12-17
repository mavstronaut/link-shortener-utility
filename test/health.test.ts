import { describe, expect, it } from 'vitest';
import { handler } from '../src/handlers/health.lambda.js';

describe('health handler', () => {
  it('returns 200 with a static ok body and no-store', async () => {
    const res = await handler();
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['Cache-Control']).toBe('no-store');
    expect(JSON.parse(res.body ?? '{}')).toEqual({ status: 'ok' });
  });

  it('exposes no version/build/commit info', async () => {
    const res = await handler();
    const text = (res.body ?? '') + JSON.stringify(res.headers ?? {});
    expect(text.toLowerCase()).not.toContain('version');
    expect(text.toLowerCase()).not.toContain('commit');
  });
});
