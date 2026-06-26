import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PKG_VERSION } from '../version.js';

// Shared mock handles, hoisted so the vi.mock factories below can reference them.
const { getDaemonHealthMock, CDPBridgeMock, cdpConnect, cdpClose } = vi.hoisted(() => {
  const cdpConnect = vi.fn();
  const cdpClose = vi.fn();
  return {
    getDaemonHealthMock: vi.fn(),
    cdpConnect,
    cdpClose,
    // Regular function (not arrow) so vitest v4 can invoke it with `new`.
    CDPBridgeMock: vi.fn(function () { return { connect: cdpConnect, close: cdpClose }; }),
  };
});

// Override only getDaemonHealth / CDPBridge; keep every other export real so the
// modules co-imported through bridge.ts (page.ts → sendCommand, etc.) still load.
vi.mock('./daemon-client.js', async (importActual) => {
  const actual = await importActual<typeof import('./daemon-client.js')>();
  return { ...actual, getDaemonHealth: getDaemonHealthMock };
});
vi.mock('./cdp.js', async (importActual) => {
  const actual = await importActual<typeof import('./cdp.js')>();
  return { ...actual, CDPBridge: CDPBridgeMock };
});

import { BrowserBridge, cdpFallbackEnabled, probeCdpEndpoint, resolveCdpEndpoint, extensionWaitMs, CDP_FALLBACK_EXTENSION_GRACE_MS } from './bridge.js';

const NO_EXTENSION = {
  state: 'no-extension',
  status: { daemonVersion: PKG_VERSION, contextId: 'test', pid: 123, extensionConnected: false },
} as const;

const READY = {
  state: 'ready',
  status: { daemonVersion: PKG_VERSION, contextId: 'test', extensionConnected: true },
} as const;

describe('resolveCdpEndpoint', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to the 9222 endpoint', () => {
    expect(resolveCdpEndpoint()).toBe('http://127.0.0.1:9222');
  });

  it('honors an explicit endpoint and strips trailing slashes', () => {
    expect(resolveCdpEndpoint({ cdpEndpoint: 'http://127.0.0.1:9333/' })).toBe('http://127.0.0.1:9333');
  });

  it('honors OPENCLI_CDP_ENDPOINT', () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'http://localhost:9999');
    expect(resolveCdpEndpoint()).toBe('http://localhost:9999');
  });
});

describe('cdpFallbackEnabled', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is on by default', () => expect(cdpFallbackEnabled({})).toBe(true));
  it('explicit false wins', () => expect(cdpFallbackEnabled({ cdpFallback: false })).toBe(false));
  it('OPENCLI_CDP_FALLBACK=0 disables it', () => {
    vi.stubEnv('OPENCLI_CDP_FALLBACK', '0');
    expect(cdpFallbackEnabled({})).toBe(false);
  });
  it('explicit true overrides the env opt-out', () => {
    vi.stubEnv('OPENCLI_CDP_FALLBACK', '0');
    expect(cdpFallbackEnabled({ cdpFallback: true })).toBe(true);
  });
});

describe('probeCdpEndpoint', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns true on an ok response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    expect(await probeCdpEndpoint('http://127.0.0.1:9222')).toBe(true);
  });

  it('returns false when the endpoint is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    expect(await probeCdpEndpoint('http://127.0.0.1:9222')).toBe(false);
  });
});

describe('BrowserBridge — direct-CDP fallback', () => {
  beforeEach(() => {
    getDaemonHealthMock.mockReset().mockResolvedValue(NO_EXTENSION);
    cdpConnect.mockReset();
    cdpClose.mockReset().mockResolvedValue(undefined);
    CDPBridgeMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('falls back to direct CDP when the extension is down and CDP is reachable', async () => {
    const fakePage = { evaluate: vi.fn().mockResolvedValue(2) };
    cdpConnect.mockResolvedValue(fakePage);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true })); // probe reachable

    const bridge = new BrowserBridge();
    const page = await bridge.connect({ session: 's', contextId: 'test', timeout: 0.3 });

    expect(page).toBe(fakePage);
    expect(bridge.transport).toBe('cdp');
    expect(bridge.cdpEndpoint).toBe('http://127.0.0.1:9222');
    expect(cdpConnect).toHaveBeenCalledWith(
      expect.objectContaining({ cdpEndpoint: 'http://127.0.0.1:9222', session: 's' }),
    );
  });

  it('rethrows the extension error when CDP is also unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))); // probe fails

    const bridge = new BrowserBridge();
    await expect(bridge.connect({ session: 's', contextId: 'test', timeout: 0.3 }))
      .rejects.toMatchObject({ kind: 'extension-not-connected' });
    expect(cdpConnect).not.toHaveBeenCalled();
    expect(bridge.transport).toBe('extension');
  });

  it('does not fall back when cdpFallback is disabled', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));

    const bridge = new BrowserBridge();
    await expect(bridge.connect({ session: 's', contextId: 'test', timeout: 0.3, cdpFallback: false }))
      .rejects.toMatchObject({ kind: 'extension-not-connected' });
    expect(cdpConnect).not.toHaveBeenCalled();
  });

  it('uses the extension transport (no fallback) when the daemon is ready', async () => {
    getDaemonHealthMock.mockResolvedValue(READY);

    const bridge = new BrowserBridge();
    const page = await bridge.connect({ session: 's', contextId: 'test', timeout: 0.3 });

    expect(bridge.transport).toBe('extension');
    expect(cdpConnect).not.toHaveBeenCalled();
    expect(page).toBeDefined();
  });
});

describe('extensionWaitMs (phase-2 #2)', () => {
  it('uses the full timeout when no CDP fallback is reachable', () => {
    expect(extensionWaitMs(10_000, false)).toBe(10_000);
  });

  it('caps the wait to the grace window when a CDP fallback is reachable', () => {
    expect(extensionWaitMs(10_000, true)).toBe(CDP_FALLBACK_EXTENSION_GRACE_MS);
  });

  it('never waits longer than the caller-requested timeout', () => {
    expect(extensionWaitMs(500, true)).toBe(500);
  });
});
