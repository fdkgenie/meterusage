import { afterEach, expect, it, vi } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OpenRouterKeys, openRouterKey, openRouterKeyErrors } from "../src/main/openrouter-keys";
import { Preferences } from "../src/main/preferences";
import { parseRequest } from "../src/main/ipc";
import { CommandFailure, endpoints, type Command, type HTTP } from "../src/main/providers/transport";
import type { Launch } from "../src/main/launch";

const roots: string[] = [];
const now = Date.parse("2026-10-16T12:00:00Z");
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const keyResponse = '{"data":{"usage":10,"limit":100}}';
const activityResponse = JSON.stringify({ data: [{ date: "2026-10-15", prompt_tokens: 10, completion_tokens: 5, requests: 2, usage: 0.5 }] });
const ok: HTTP = async url => url === endpoints.openRouterActivity ? activityResponse : keyResponse;
const helper = (overrides: Partial<Command> = {}) => vi.fn<Command>(async () => "saved-openrouter-key");

/** In-memory `defaults` so a live-shaped macOS launch never touches the real preferences domain. */
function fakeDefaults() {
  const stored = new Map<string, { type: string; value: string }>();
  const command: Command = async (binary, args) => {
    if (binary !== "/usr/bin/defaults") throw new Error("unexpected command");
    const [, , key] = args;
    if (args[0] === "write") {
      const [flag, value] = [args[3], args[4]];
      stored.set(key, { type: flag === "-bool" ? "boolean" : flag === "-float" ? "float" : "string", value: flag === "-bool" ? (value === "true" ? "1" : "0") : value });
      return "";
    }
    const entry = stored.get(key);
    if (!entry) throw new Error("absent fixture preference");
    return args[0] === "read-type" ? `Type is ${entry.type}` : entry.value;
  };
  return command;
}

async function setup(options: { launch?: Partial<Launch> } = {}) {
  const home = mkdtempSync(join(tmpdir(), "meterusage-openrouter-")); roots.push(home);
  const launch: Launch = { home, data: home, env: {}, demo: false, candidate: false, platform: "darwin", ...options.launch };
  const prefs = await Preferences.load(launch, fakeDefaults(), "dev.meterusage.openrouter-fixture");
  const command = helper(), http = vi.fn<HTTP>(ok);
  const keys = new OpenRouterKeys(launch, prefs, "/fixture/helper", http, command, () => now);
  return { home, launch, prefs, command, http, keys };
}

it("verifies a pasted key before exposing it to collection and never persists it", async () => {
  const { keys, prefs, home } = await setup();
  await keys.save("api", "synthetic-openrouter-key", false);
  expect(keys.state()).toMatchObject({ sessionApi: true, savedApi: false });
  expect(prefs.values.openRouterApiKeySaved ?? false).toBe(false);
  const published = JSON.stringify([keys.state(), prefs.values]);
  expect(published).not.toContain("synthetic-openrouter-key");
  expect(await keys.resolve("api")).toBe("synthetic-openrouter-key");
  expect(JSON.stringify(keys.state())).not.toContain(home);
});

it("refuses a rejected key without storing it or offering it to collection", async () => {
  const { keys, http, command } = await setup();
  http.mockRejectedValue(new (await import("../src/domain/models")).Unavailable("notSignedIn", "OpenRouter"));
  await expect(keys.save("api", "synthetic-bad-key", true)).rejects.toThrow(openRouterKeyErrors.auth);
  expect(keys.state()).toMatchObject({ sessionApi: false, savedApi: false });
  expect(command).not.toHaveBeenCalled();
});

it("reports a Management key that cannot read activity, and transport failures, with fixed messages", async () => {
  const { keys, http } = await setup();
  const { Unavailable } = await import("../src/domain/models");
  http.mockRejectedValueOnce(new Unavailable("dataNotFound", "OpenRouter Management Key"));
  await expect(keys.save("management", "synthetic-api-only-key")).rejects.toThrow(openRouterKeyErrors.management);
  http.mockRejectedValueOnce(new Error("synthetic upstream body"));
  await expect(keys.save("api", "synthetic-key")).rejects.toThrow(openRouterKeyErrors.unavailable);
  expect(keys.state()).toMatchObject({ sessionApi: false, sessionManagement: false });
});

it("saves only on request, through stdin with fixed helper flags, then marks the preference", async () => {
  const { keys, command, prefs } = await setup();
  await keys.save("management", "synthetic-management-key", true);
  expect(command).toHaveBeenCalledExactlyOnceWith("/fixture/helper", ["--api-openrouter-management", "--save", "--allow-ui"], expect.objectContaining({ input: "synthetic-management-key" }));
  expect(prefs.values.openRouterManagementKeySaved).toBe(true);
  expect(JSON.stringify(prefs.values)).not.toContain("synthetic-management-key");
});

it("keeps a working session key when the Keychain save fails but does not set the marker", async () => {
  const { keys, command, prefs } = await setup();
  command.mockRejectedValue(new Error("synthetic keychain failure"));
  await expect(keys.save("api", "synthetic-key", true)).rejects.toThrow(openRouterKeyErrors.save);
  expect(keys.state()).toMatchObject({ sessionApi: true, savedApi: false });
  expect(prefs.values.openRouterApiKeySaved ?? false).toBe(false);
});

it("reads a saved key only with an explicit click and a Keychain prompt", async () => {
  const { keys, command, prefs } = await setup();
  await prefs.set("openRouterApiKeySaved", true);
  command.mockResolvedValue("saved-openrouter-key");
  await keys.useSaved("api");
  expect(command).toHaveBeenCalledExactlyOnceWith("/fixture/helper", ["--api-openrouter", "--allow-ui"], expect.objectContaining({ maxBytes: 8192 }));
  expect(await keys.resolve("api")).toBe("saved-openrouter-key");
});

it("reports missing and denied saved keys without falling back to another credential", async () => {
  const { keys, command, prefs } = await setup();
  await prefs.set("openRouterApiKeySaved", true);
  command.mockResolvedValue("   ");
  await expect(keys.useSaved("api")).rejects.toThrow(openRouterKeyErrors.savedMissing);
  command.mockRejectedValue(new Error("denied"));
  await expect(keys.useSaved("api")).rejects.toThrow(openRouterKeyErrors.savedAccess);
  expect(keys.state()).toMatchObject({ sessionApi: false });
});

it("distinguishes a background Keychain denial from a missing item while collecting", async () => {
  const { keys, command, prefs } = await setup();
  await prefs.set("openRouterApiKeySaved", true);
  command.mockRejectedValue(new CommandFailure(2));
  await expect(keys.resolve("api")).rejects.toMatchObject({ code: "keychainDenied" });
  command.mockRejectedValue(new CommandFailure(1));
  await expect(keys.resolve("api")).rejects.toMatchObject({ code: "notSignedIn" });
});

it("never touches the Keychain while no key was saved", async () => {
  const { keys, command, launch } = await setup({ launch: { env: { OPENROUTER_API_KEY: "env-openrouter-key" } } });
  await expect(keys.resolve("api")).resolves.toBe("env-openrouter-key");
  expect(launch.env.OPENROUTER_API_KEY).toBe("env-openrouter-key");
  expect(command).not.toHaveBeenCalled();
});

it("prefers a session key, then a saved item, then the existing environment file", async () => {
  const { keys, command, prefs, launch } = await setup({ launch: { env: { OPENROUTER_API_KEY: "env-key" } } });
  await prefs.set("openRouterApiKeySaved", true);
  command.mockResolvedValue("saved-key");
  await expect(keys.resolve("api")).resolves.toBe("saved-key");
  await keys.save("api", "session-key", false);
  await expect(keys.resolve("api")).resolves.toBe("session-key");
  await keys.remove("api");
  expect(launch.env.OPENROUTER_API_KEY).toBe("env-key");
});

it("falls back from a missing Management key to the API key", async () => {
  const { keys, command } = await setup();
  expect(await keys.resolve("management")).toBeUndefined();
  await keys.save("api", "session-api-key", false);
  command.mockClear();
  await expect(keys.resolve("management")).resolves.toBe("session-api-key");
  expect(command).not.toHaveBeenCalled();
});

it("removes the session copy, the Keychain item and the marker", async () => {
  const { keys, command, prefs } = await setup();
  await keys.save("api", "synthetic-key", true);
  command.mockClear();
  await keys.remove("api");
  expect(command).toHaveBeenCalledExactlyOnceWith("/fixture/helper", ["--api-openrouter", "--delete", "--allow-ui"], expect.any(Object));
  expect(prefs.values.openRouterApiKeySaved).toBe(false);
  expect(keys.state()).toMatchObject({ sessionApi: false, savedApi: false });
});

it("keeps the marker when the Keychain delete fails", async () => {
  const { keys, command, prefs } = await setup();
  await keys.save("api", "synthetic-key", true);
  command.mockRejectedValue(new Error("delete failed"));
  await expect(keys.remove("api")).rejects.toThrow(openRouterKeyErrors.remove);
  expect(prefs.values.openRouterApiKeySaved).toBe(true);
});

it.each([
  { demo: true }, { candidate: true }, { profile: "/synthetic" }, { codexTest: true }, { claudeTest: true },
])("refuses every key action in a restricted profile (%j)", async mode => {
  const { keys, command, http } = await setup({ launch: mode });
  for (const action of [() => keys.save("api", "synthetic-key", true), () => keys.useSaved("api"), () => keys.remove("api")])
    await expect(action()).rejects.toThrow(openRouterKeyErrors.profile);
  expect(command).not.toHaveBeenCalled(); expect(http).not.toHaveBeenCalled();
});

it("refuses a duplicate request for one kind while permitting the other", async () => {
  const { keys, http } = await setup();
  let finish!: (value: string) => void;
  http.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  const pending = keys.save("api", "synthetic-key");
  await expect(keys.save("api", "synthetic-other")).rejects.toThrow(openRouterKeyErrors.busy);
  await keys.save("management", "synthetic-management");
  finish(keyResponse); await pending;
});

it("aborts an in-flight request and refuses later work after quit", async () => {
  const { keys } = await setup();
  let finish!: (value: string) => void;
  const http = (keys as unknown as { http: { mockImplementationOnce: (f: () => Promise<string>) => void } }).http;
  http.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  const pending = keys.save("api", "synthetic-key", true), signal = (keys as unknown as { busy: Map<string, AbortController> }).busy.get("api")!.signal;
  keys.stop();
  expect(signal.aborted).toBe(true);
  finish(keyResponse);
  await expect(pending).rejects.toThrow();
  await expect(keys.save("api", "synthetic-key")).rejects.toThrow(openRouterKeyErrors.unavailable);
  expect(keys.running).toBe(false);
});

it("keeps the existing environment and file key readers, preferring the environment", async () => {
  const home = mkdtempSync(join(tmpdir(), "meterusage-openrouter-files-")); roots.push(home);
  expect(openRouterKey({ home, data: home, env: {}, demo: false, candidate: false })).toBeUndefined();
  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync(join(home, ".openrouter"), { recursive: true });
  writeFileSync(join(home, ".openrouter/api-key"), "file-api-key\n");
  writeFileSync(join(home, ".openrouter/management-key"), "file-management-key");
  expect(openRouterKey({ home, data: home, env: {}, demo: false, candidate: false })).toBe("file-api-key");
  expect(openRouterKey({ home, data: home, env: {}, demo: false, candidate: false }, true)).toBe("file-management-key");
  expect(openRouterKey({ home, data: home, env: { OPENROUTER_API_KEY: "env-key" }, demo: false, candidate: false })).toBe("env-key");
  // A missing Management key still falls back to the API key, as before.
  rmSync(join(home, ".openrouter/management-key"));
  expect(openRouterKey({ home, data: home, env: {}, demo: false, candidate: false }, true)).toBe("file-api-key");
  expect(() => openRouterKey({ home, data: home, env: {}, demo: true, candidate: true })).toThrow("demo");
});

it("accepts only exact, bounded key requests from the renderer", () => {
  for (const kind of ["api", "management"] as const) {
    expect(parseRequest({ action: "openRouterKeyUseSaved", kind })).toEqual({ action: "openRouterKeyUseSaved", kind });
    expect(parseRequest({ action: "openRouterKeyRemove", kind })).toEqual({ action: "openRouterKeyRemove", kind });
    const request = { action: "openRouterKeySave", kind, apiKey: "synthetic-key" };
    expect(parseRequest(request)).toEqual(request);
    expect(parseRequest({ ...request, remember: true })).toEqual({ ...request, remember: true });
    for (const extra of [{ provider: "openai" }, { service: "x" }, { account: "x" }, { allowUI: true }, { path: "/tmp" }])
      expect(() => parseRequest({ ...request, ...extra })).toThrow("Invalid request");
  }
  for (const kind of ["", "API", "admin", null, 1, ["api"]]) expect(() => parseRequest({ action: "openRouterKeyRemove", kind })).toThrow("Invalid request");
  for (const apiKey of ["", "x".repeat(8193), "a b", "a\u00a0b", null, 1, {}])
    expect(() => parseRequest({ action: "openRouterKeySave", kind: "api", apiKey })).toThrow("Invalid request");
  for (const remember of [null, 1, "true"]) expect(() => parseRequest({ action: "openRouterKeySave", kind: "api", apiKey: "synthetic", remember })).toThrow("Invalid request");
});

it("publishes only non-secret state to Settings", async () => {
  const { keys } = await setup();
  await keys.save("api", "synthetic-secret-key", false);
  const state = keys.state();
  expect(Object.keys(state).sort()).toEqual(["savedApi", "savedManagement", "sessionApi", "sessionManagement"]);
  expect(JSON.stringify(state)).not.toContain("synthetic-secret-key");
});
