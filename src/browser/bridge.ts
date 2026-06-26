/**
 * Browser session manager — auto-spawns daemon and provides IPage.
 */

import type { ChildProcess } from 'node:child_process';
import type { IPage } from '../types.js';
import type { IBrowserFactory } from '../runtime.js';
import { Page } from './page.js';
import { CDPBridge } from './cdp.js';
import { getDaemonHealth, requestDaemonShutdown } from './daemon-client.js';
import { DEFAULT_DAEMON_PORT, DEFAULT_CDP_ENDPOINT } from '../constants.js';
import { BrowserConnectError } from '../errors.js';
import { PKG_VERSION } from '../version.js';
import { resolveProfileContextId } from './profile.js';
import { resolveDaemonLaunchSpec, spawnDaemonProcess, waitForDaemonStop } from './daemon-lifecycle.js';

const DAEMON_SPAWN_TIMEOUT = 10000; // 10s to wait for daemon + extension

export type BrowserBridgeState = 'idle' | 'connecting' | 'connected' | 'closing' | 'closed';

/** Which transport backs the active page. */
export type BrowserTransport = 'extension' | 'cdp';

/**
 * Options for BrowserBridge.connect(). Superset of IBrowserFactory's connect
 * options plus the direct-CDP fallback controls.
 */
export interface BrowserConnectOpts {
  timeout?: number;
  session?: string;
  cdpEndpoint?: string;
  /**
   * Enable the direct-CDP fallback when the extension is unavailable.
   * Default: on. Set false (or OPENCLI_CDP_FALLBACK=0) to force the
   * extension-only path (e.g. for diagnostics).
   */
  cdpFallback?: boolean;
  contextId?: string;
  idleTimeout?: number;
  windowMode?: 'foreground' | 'background';
  surface?: 'browser' | 'adapter';
  siteSession?: 'ephemeral' | 'persistent';
}

/**
 * Browser factory: manages daemon lifecycle and provides IPage instances.
 *
 * Primary transport is the Chrome extension (via the local daemon). When the
 * extension is unavailable (not installed / disabled / crashed) the bridge
 * transparently degrades to a direct CDP connection (Chrome
 * --remote-debugging-port, default 9222) so browser commands keep working.
 */
export class BrowserBridge implements IBrowserFactory {
  private _state: BrowserBridgeState = 'idle';
  private _page: IPage | null = null;
  private _daemonProc: ChildProcess | null = null;
  private _cdpBridge: CDPBridge | null = null;
  private _transport: BrowserTransport = 'extension';
  private _cdpEndpoint: string | null = null;

  get state(): BrowserBridgeState {
    return this._state;
  }

  /** Transport backing the active page: 'extension' (default) or 'cdp' (9222 fallback). */
  get transport(): BrowserTransport {
    return this._transport;
  }

  /** CDP endpoint in use when transport === 'cdp', else null. */
  get cdpEndpoint(): string | null {
    return this._cdpEndpoint;
  }

  async connect(opts: BrowserConnectOpts = {}): Promise<IPage> {
    if (this._state === 'connected' && this._page) return this._page;
    if (this._state === 'connecting') throw new Error('Already connecting');
    if (this._state === 'closing') throw new Error('Session is closing');
    if (this._state === 'closed') throw new Error('Session is closed');

    this._state = 'connecting';

    try {
      const contextId = opts.contextId ?? resolveProfileContextId();
      if (!opts.session?.trim()) throw new Error('Browser session is required');

      try {
        await this._ensureDaemon(opts, contextId);
      } catch (err) {
        // Extension unavailable (not installed / disabled / crashed) → try the
        // direct-CDP fallback before giving up, so browser commands keep working.
        if (
          cdpFallbackEnabled(opts)
          && err instanceof BrowserConnectError
          && err.kind === 'extension-not-connected'
        ) {
          this._page = await this._connectCdpFallback(opts, err);
          this._transport = 'cdp';
          this._state = 'connected';
          return this._page;
        }
        throw err;
      }

      this._page = new Page(opts.session.trim(), opts.idleTimeout, contextId, opts.windowMode, opts.surface, opts.siteSession);
      this._transport = 'extension';
      this._state = 'connected';
      return this._page;
    } catch (err) {
      this._state = 'idle';
      throw err;
    }
  }

  /**
   * Connect to Chrome directly over CDP (the extension's --remote-debugging-port)
   * as a fallback when the extension bridge is unavailable. Returns an IPage
   * backed by the existing CDPBridge so downstream command code is unchanged.
   */
  private async _connectCdpFallback(opts: BrowserConnectOpts, extensionError: BrowserConnectError): Promise<IPage> {
    const endpoint = resolveCdpEndpoint(opts);
    if (!(await probeCdpEndpoint(endpoint))) {
      throw new BrowserConnectError(
        extensionError.message,
        `${extensionError.hint ? extensionError.hint + '\n\n' : ''}`
        + `Direct-CDP fallback is also unavailable: no Chrome reachable at ${endpoint}.\n`
        + `Enable it by launching Chrome with --remote-debugging-port=9222 --remote-allow-origins=*, `
        + `or point OPENCLI_CDP_ENDPOINT at a running endpoint.`,
        'extension-not-connected',
      );
    }

    const cdp = new CDPBridge();
    this._cdpBridge = cdp;
    this._cdpEndpoint = endpoint;
    const page = await cdp.connect({
      timeout: opts.timeout,
      session: opts.session,
      cdpEndpoint: endpoint,
      contextId: opts.contextId,
      idleTimeout: opts.idleTimeout,
      windowMode: opts.windowMode,
      surface: opts.surface,
      siteSession: opts.siteSession,
    });
    emitCdpFallbackNotice(endpoint);
    return page;
  }

  async close(): Promise<void> {
    if (this._state === 'closed') return;
    this._state = 'closing';
    // We don't kill the daemon — it's persistent.
    // Tear down the CDP fallback connection (if any) and clean up our reference.
    if (this._cdpBridge) {
      await this._cdpBridge.close().catch(() => {});
      this._cdpBridge = null;
    }
    this._page = null;
    this._transport = 'extension';
    this._cdpEndpoint = null;
    this._state = 'closed';
  }

  private async _ensureDaemon(opts: BrowserConnectOpts, contextId?: string): Promise<void> {
    const timeoutSeconds = opts.timeout;
    const effectiveSeconds = (timeoutSeconds && timeoutSeconds > 0) ? timeoutSeconds : Math.ceil(DAEMON_SPAWN_TIMEOUT / 1000);
    const timeoutMs = effectiveSeconds * 1000;

    const health = await getDaemonHealth({ contextId });

    // Detect stale daemon before any fast path. A stale daemon can still have
    // the extension connected, so this cannot live only in the no-extension branch.
    const daemonVersion = health.status?.daemonVersion;
    const isStale = !!health.status && (!daemonVersion || daemonVersion !== PKG_VERSION);
    let staleDaemonReplaced = false;

    if (isStale) {
      // Stale daemon — restart it so all browser commands run against the
      // currently installed package code, not the old daemon binary.
      const reason = daemonVersion
        ? `v${daemonVersion} ≠ v${PKG_VERSION}`
        : `pre-version daemon, CLI is v${PKG_VERSION}`;
      if (process.env.OPENCLI_VERBOSE || process.stderr.isTTY) {
        process.stderr.write(`⚠️  Stale daemon detected (${reason}). Restarting...\n`);
      }
      const shutdownAccepted = await requestDaemonShutdown();
      let portReleased = shutdownAccepted && await waitForDaemonStop(3000);

      if (!portReleased) {
        // Graceful shutdown failed (old daemon hung, /shutdown unsupported, etc.).
        // The daemon already reports its own pid in `/status`, so SIGKILL it
        // directly rather than asking the user to run `opencli daemon stop`.
        const stalePid = health.status?.pid;
        if (typeof stalePid === 'number' && Number.isInteger(stalePid) && stalePid > 0) {
          try {
            process.kill(stalePid, 'SIGKILL');
          } catch {
            // EPERM (cross-user owner) / ESRCH (already dead) — either way, still
            // poll the port: ESRCH means the process is already gone, EPERM means
            // we can't help. The poll resolves both cases without re-throwing.
          }
          portReleased = await waitForDaemonStop(2000);
        }
      }

      if (!portReleased) {
        // Stale daemon replacement failed — don't blindly spawn on an occupied port
        throw new BrowserConnectError(
          'Stale daemon could not be replaced',
          `A stale daemon (${reason}) is running but did not shut down (graceful + SIGKILL both failed).\n` +
          '  Run manually: opencli daemon stop && opencli doctor',
          'daemon-not-running',
        );
      }
      // Port released — fall through to spawn a fresh daemon
      staleDaemonReplaced = true;
    }

    // Fast path: everything ready
    if (!staleDaemonReplaced && health.state === 'ready') return;

    if (!staleDaemonReplaced && health.state === 'profile-required') {
      throw new BrowserConnectError(
        'Multiple Browser Bridge profiles are connected',
        'Select one with --profile <name>, OPENCLI_PROFILE=<name>, or opencli profile use <name>.\n' +
        'Run opencli profile list to see connected profiles.',
        'profile-required',
      );
    }

    if (!staleDaemonReplaced && health.state === 'profile-disconnected') {
      const label = contextId ?? health.status.contextId ?? 'unknown';
      throw new BrowserConnectError(
        `Browser profile "${label}" is not connected`,
        'Open the matching Chrome profile and make sure the OpenCLI extension is enabled, or choose another profile with opencli profile use <name>.',
        'profile-disconnected',
      );
    }

    // Daemon running but no extension
    if (!staleDaemonReplaced && health.state === 'no-extension') {
      // Same version — wait for extension to connect
      if (process.env.OPENCLI_VERBOSE || process.stderr.isTTY) {
        process.stderr.write('⏳ Waiting for Chrome/Chromium extension to connect...\n');
        process.stderr.write('   Make sure Chrome or Chromium is open and the OpenCLI extension is enabled.\n');
      }
      // Phase-2 #2: if a direct-CDP fallback is reachable, don't burn the full
      // connect timeout waiting for an extension that may be down — give it a
      // short grace window then fail fast so connect() degrades to CDP quickly.
      // The extension still wins if it connects within the grace; with no
      // fallback reachable we keep the full timeout (give the extension max time).
      const fallbackReachable = cdpFallbackEnabled(opts) && await probeCdpEndpoint(resolveCdpEndpoint(opts));
      const extWaitMs = extensionWaitMs(timeoutMs, fallbackReachable);
      if (await this._pollUntilReady(extWaitMs, contextId)) return;
      const finalHealth = await getDaemonHealth({ contextId });
      if (finalHealth.state === 'profile-required') {
        throw new BrowserConnectError(
          'Multiple Browser Bridge profiles are connected',
          'Select one with --profile <name>, OPENCLI_PROFILE=<name>, or opencli profile use <name>.\n' +
          'Run opencli profile list to see connected profiles.',
          'profile-required',
        );
      }
      if (finalHealth.state === 'profile-disconnected') {
        const label = contextId ?? finalHealth.status.contextId ?? 'unknown';
        throw new BrowserConnectError(
          `Browser profile "${label}" is not connected`,
          'Open the matching Chrome profile and make sure the OpenCLI extension is enabled, or choose another profile with opencli profile use <name>.',
          'profile-disconnected',
        );
      }
      throw new BrowserConnectError(
        'Browser Bridge extension not connected',
        'Make sure Chrome/Chromium is open and the extension is enabled.\n' +
        'If the extension is installed, try: opencli daemon stop && opencli doctor\n' +
        'If not installed:\n' +
        '  1. Download: https://github.com/jackwener/opencli/releases\n' +
        '  2. Open chrome://extensions → Developer Mode → Load unpacked',
        'extension-not-connected',
      );
    }

    // No daemon — spawn one
    if (process.env.OPENCLI_VERBOSE || process.stderr.isTTY) {
      process.stderr.write('⏳ Starting daemon...\n');
    }

    this._daemonProc = spawnDaemonProcess();

    // Wait for daemon + extension
    if (await this._pollUntilReady(timeoutMs, contextId)) return;

    const finalHealth = await getDaemonHealth({ contextId });
    if (finalHealth.state === 'profile-required') {
      throw new BrowserConnectError(
        'Multiple Browser Bridge profiles are connected',
        'Select one with --profile <name>, OPENCLI_PROFILE=<name>, or opencli profile use <name>.\n' +
        'Run opencli profile list to see connected profiles.',
        'profile-required',
      );
    }
    if (finalHealth.state === 'profile-disconnected') {
      const label = contextId ?? finalHealth.status.contextId ?? 'unknown';
      throw new BrowserConnectError(
        `Browser profile "${label}" is not connected`,
        'Open the matching Chrome profile and make sure the OpenCLI extension is enabled, or choose another profile with opencli profile use <name>.',
        'profile-disconnected',
      );
    }
    if (finalHealth.state === 'no-extension') {
      throw new BrowserConnectError(
        'Browser Bridge extension not connected',
        'Make sure Chrome/Chromium is open and the extension is enabled.\n' +
        'If the extension is installed, try: opencli daemon stop && opencli doctor\n' +
        'If not installed:\n' +
        '  1. Download: https://github.com/jackwener/opencli/releases\n' +
        '  2. Open chrome://extensions → Developer Mode → Load unpacked',
        'extension-not-connected',
      );
    }

    throw new BrowserConnectError(
      'Failed to start opencli daemon',
      `Try running manually:\n  node ${resolveDaemonLaunchSpec().scriptPath}\nMake sure port ${DEFAULT_DAEMON_PORT} is available.`,
      'daemon-not-running',
    );
  }

  /** Poll getDaemonHealth() until state is 'ready' or deadline is reached. */
  private async _pollUntilReady(timeoutMs: number, contextId?: string): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      const h = await getDaemonHealth({ contextId });
      if (h.state === 'ready') return true;
    }
    return false;
  }
}

/** Whether the direct-CDP fallback should be attempted for this connect call. */
export function cdpFallbackEnabled(opts: BrowserConnectOpts): boolean {
  if (opts.cdpFallback === false) return false;
  if (opts.cdpFallback === true) return true;
  return process.env.OPENCLI_CDP_FALLBACK !== '0';
}

/**
 * Phase-2 #2: grace window (ms) to wait for the extension before fast-failing to
 * the CDP fallback, when a CDP endpoint is reachable. Short enough to degrade
 * quickly when the extension is truly down, long enough that a mid-handshake
 * extension still wins.
 */
export const CDP_FALLBACK_EXTENSION_GRACE_MS = 2000;

/**
 * How long to wait for the extension in the no-extension state: a short grace
 * window when a CDP fallback is reachable (fail fast → degrade to CDP), else the
 * full connect timeout (no fallback, so give the extension maximum time).
 */
export function extensionWaitMs(fullTimeoutMs: number, cdpFallbackReachable: boolean): number {
  if (!cdpFallbackReachable) return fullTimeoutMs;
  return Math.min(fullTimeoutMs, CDP_FALLBACK_EXTENSION_GRACE_MS);
}

/** Resolve the CDP endpoint for the fallback: explicit opt > OPENCLI_CDP_ENDPOINT > default (9222). */
export function resolveCdpEndpoint(opts: { cdpEndpoint?: string } = {}): string {
  const raw = opts.cdpEndpoint ?? process.env.OPENCLI_CDP_ENDPOINT ?? DEFAULT_CDP_ENDPOINT;
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Quick reachability probe for a Chrome DevTools endpoint via /json/version.
 * Returns false on any error or timeout so callers can fall through cleanly.
 */
export async function probeCdpEndpoint(endpoint: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${endpoint}/json/version`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let cdpFallbackNoticeShown = false;
/** One-time stderr notice that the bridge degraded to direct-CDP (9222) mode. */
function emitCdpFallbackNotice(endpoint: string): void {
  if (cdpFallbackNoticeShown) return;
  cdpFallbackNoticeShown = true;
  if (process.env.OPENCLI_VERBOSE || process.stderr.isTTY) {
    process.stderr.write(
      `⚠️  OpenCLI: browser extension not connected — falling back to direct CDP at ${endpoint} (9222 mode).\n`
      + `   navigate / eval / screenshot / cookies / network-capture work in this mode; multi-tab\n`
      + `   management and owned-window isolation are limited. Install or enable the extension for full features.\n`,
    );
  }
}
