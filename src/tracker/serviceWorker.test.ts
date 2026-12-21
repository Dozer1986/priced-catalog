import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerServiceWorker } from './serviceWorker';

function setup(controller: object | null) {
  const on: Record<string, () => void> = {};
  const update = vi.fn(() => Promise.resolve());
  const register = vi.fn(() => Promise.resolve({ update }));
  const append = vi.fn();
  vi.stubEnv('PROD', true);
  vi.stubGlobal('navigator', {
    serviceWorker: { controller, register, addEventListener: (type: string, fn: () => void) => (on[type] = fn) },
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    getElementById: () => null,
    createElement: () => ({ style: {} }),
    addEventListener: (type: string, fn: () => void) => (on[type] = fn),
    body: { append },
  });
  return { on, update, register, append };
}

describe('registerServiceWorker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('offers a reload when a new version replaces the one that served the page', () => {
    const { on, append } = setup({});
    registerServiceWorker('backsplash.html');
    on.controllerchange?.();
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('stays quiet on a first visit, then offers the next version', () => {
    const { on, append } = setup(null);
    registerServiceWorker('backsplash.html');
    on.controllerchange?.();
    expect(append).not.toHaveBeenCalled();
    on.controllerchange?.();
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('looks for a new version when an open page comes back into view', async () => {
    const { on, update } = setup({});
    registerServiceWorker('backsplash.html');
    await Promise.resolve();
    on.visibilitychange?.();
    expect(update).toHaveBeenCalledTimes(1);
  });
});
