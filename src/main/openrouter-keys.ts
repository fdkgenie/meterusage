import { endpoints, runCommand, CommandFailure, type Command, type HTTP } from "./providers/transport";
import { parseOpenRouter, text } from "./providers/parsers";
import { openRouterUsage } from "./providers/usage";
import { Unavailable } from "../domain/models";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Launch } from "./launch";
import type { Preferences } from "./preferences";

/** Existing key readers: environment first, then the supported local files. No Keychain, no network. */
export function openRouterKey(launch: Launch, management = false): string | undefined {
  if (launch.demo) throw new Error("Live key discovery is disabled in demo mode");
  const keyName = management ? "OPENROUTER_MANAGEMENT_KEY" : "OPENROUTER_API_KEY", filename = management ? "management-key" : "api-key";
  const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return; } };
  const key = text(launch.env[keyName]) ?? [`.cli-proxy-api/openrouter-${filename}`, `.openrouter/${filename}`, `.config/openrouter/${filename}`].map(p => text(read(join(launch.home, p)))).find(Boolean);
  return key ?? (management ? openRouterKey(launch) : undefined);
}

export type OpenRouterKeyKind = "api" | "management";

/** Fixed errors only: no key value, provider body or transport text crosses this boundary. */
export const openRouterKeyErrors = {
  settings: "Open Settings to change the OpenRouter key.",
  profile: "OpenRouter key entry is unavailable in demo or isolated profiles.",
  busy: "An OpenRouter key request is already in progress.",
  auth: "OpenRouter rejected that key",
  management: "That key cannot read OpenRouter activity. Paste a Management key.",
  unavailable: "Could not verify the OpenRouter key. Try again.",
  save: "The key works, but it could not be saved in macOS Keychain. Try again.",
  savedAccess: "Could not read the saved OpenRouter key. Approve MeterUsage access in macOS Keychain and try again.",
  savedMissing: "No saved OpenRouter key for this provider. Paste a key to save it.",
  remove: "Could not remove the saved OpenRouter key. Try again.",
  unsupported: "Saving keys is macOS-only. Use OPENROUTER_API_KEY or a local key file here.",
} as const;

const keys = {
  api: { flag: "--api-openrouter", pref: "openRouterApiKeySaved", name: "OpenRouter API key" },
  management: { flag: "--api-openrouter-management", pref: "openRouterManagementKeySaved", name: "OpenRouter Management key" },
} as const;

/** Session-only keys: they stay in main-process memory and never reach preferences, snapshots or the renderer. */
export class OpenRouterKeys {
  private readonly session = new Map<OpenRouterKeyKind, string>();
  private readonly busy = new Map<OpenRouterKeyKind, AbortController>();
  private stopped = false;
  constructor(
    private readonly launch: Launch,
    private readonly prefs: Preferences,
    private readonly helper: string | undefined,
    private readonly http: HTTP,
    private readonly command: Command = runCommand,
    private readonly now: () => number = Date.now,
  ) {}

  get running() { return this.busy.size > 0; }

  private get mac() { return (this.launch.platform ?? process.platform) === "darwin"; }
  /** Demo and isolated test profiles never read a live key or the Keychain. */
  private get restricted() { return this.launch.demo || this.launch.candidate || this.launch.profile !== undefined || this.launch.codexTest === true || this.launch.claudeTest === true; }

  /** Whether a key is stored in the Keychain, without touching the item. */
  state() {
    return {
      savedApi: this.mac && this.prefs.values.openRouterApiKeySaved === true,
      savedManagement: this.mac && this.prefs.values.openRouterManagementKeySaved === true,
      sessionApi: this.session.has("api"),
      sessionManagement: this.session.has("management"),
    };
  }

  private async stored(kind: OpenRouterKeyKind, allowUI: boolean, signal?: AbortSignal): Promise<string | undefined> {
    if (!this.mac || !this.helper || this.prefs.values[keys[kind].pref] !== true) return undefined;
    try {
      const key = (await this.command(this.helper, allowUI ? [keys[kind].flag, "--allow-ui"] : [keys[kind].flag], { signal, timeoutMs: allowUI ? 60000 : 5000, maxBytes: 8192 })).trim();
      return key || undefined;
    } catch (error) {
      // Exit 2: the item exists, but the background read was not granted Always Allow.
      if (!allowUI && error instanceof CommandFailure && error.exitCode === 2) throw new Unavailable("keychainDenied", "OpenRouter");
      throw new Unavailable("notSignedIn", "OpenRouter");
    }
  }

  /** Session key, then the saved Keychain item, then the existing environment and file readers. */
  async resolve(kind: OpenRouterKeyKind, signal?: AbortSignal): Promise<string | undefined> {
    const session = this.session.get(kind);
    if (session) return session;
    if (!this.restricted) {
      const saved = await this.stored(kind, false, signal);
      if (saved) return saved;
    }
    const local = openRouterKey(this.launch, kind === "management");
    if (local) return local;
    return kind === "management" ? this.resolve("api", signal) : undefined;
  }

  private async verify(kind: OpenRouterKeyKind, key: string, signal: AbortSignal) {
    try {
      if (kind === "api") {
        const [raw, supplement] = await Promise.all([
          this.http(endpoints.openRouterKey, "openRouter", key, signal),
          this.http(endpoints.openRouterCredits, "openRouter", key, signal).catch(() => undefined),
        ]);
        parseOpenRouter(raw, supplement, this.now());
      } else openRouterUsage(await this.http(endpoints.openRouterActivity, "openRouter", key, signal), this.now());
    } catch (error) {
      if (error instanceof Unavailable && error.code === "notSignedIn") throw new Error(openRouterKeyErrors.auth);
      if (kind === "management" && error instanceof Unavailable && error.code === "dataNotFound") throw new Error(openRouterKeyErrors.management);
      throw new Error(openRouterKeyErrors.unavailable);
    }
  }

  private begin(kind: OpenRouterKeyKind) {
    if (this.restricted) throw new Error(openRouterKeyErrors.profile);
    if (this.stopped) throw new Error(openRouterKeyErrors.unavailable);
    if (this.busy.has(kind)) throw new Error(openRouterKeyErrors.busy);
    const controller = new AbortController();
    this.busy.set(kind, controller);
    return controller;
  }

  /** Verifies a pasted key before it is used; saving is a separate, explicit opt-in. */
  async save(kind: OpenRouterKeyKind, apiKey: string, remember = false) {
    const controller = this.begin(kind);
    try {
      if (remember && !this.mac) throw new Error(openRouterKeyErrors.unsupported);
      await this.verify(kind, apiKey, controller.signal);
      controller.signal.throwIfAborted();
      if (this.stopped) throw new Error(openRouterKeyErrors.unavailable);
      this.session.set(kind, apiKey);
      if (remember) {
        try {
          controller.signal.throwIfAborted();
          if (!this.helper) throw new Error();
          await this.command(this.helper, [keys[kind].flag, "--save", "--allow-ui"], { input: apiKey, signal: controller.signal, timeoutMs: 60000, maxBytes: 8192 });
        } catch { throw new Error(openRouterKeyErrors.save); }
        await this.prefs.set(keys[kind].pref, true);
      }
    } finally { this.busy.delete(kind); }
  }

  /** Reads an already-saved key, with the Keychain prompt the user's click allows. */
  async useSaved(kind: OpenRouterKeyKind) {
    const controller = this.begin(kind);
    try {
      let saved: string | undefined;
      try { saved = await this.stored(kind, true, controller.signal); }
      catch { throw new Error(openRouterKeyErrors.savedAccess); }
      if (!saved) throw new Error(openRouterKeyErrors.savedMissing);
      await this.verify(kind, saved, controller.signal);
      controller.signal.throwIfAborted();
      if (this.stopped) throw new Error(openRouterKeyErrors.unavailable);
      this.session.set(kind, saved);
    } finally { this.busy.delete(kind); }
  }

  /** Forgets the session copy and, when one was saved, removes the Keychain item and its marker. */
  async remove(kind: OpenRouterKeyKind) {
    const controller = this.begin(kind);
    try {
      this.session.delete(kind);
      if (!this.mac || !this.helper || this.prefs.values[keys[kind].pref] !== true) return;
      try { await this.command(this.helper, [keys[kind].flag, "--delete", "--allow-ui"], { signal: controller.signal, timeoutMs: 60000, maxBytes: 8192 }); }
      catch { throw new Error(openRouterKeyErrors.remove); }
      await this.prefs.set(keys[kind].pref, false);
    } finally { this.busy.delete(kind); }
  }

  stop() { this.stopped = true; for (const controller of this.busy.values()) controller.abort(); }
}
