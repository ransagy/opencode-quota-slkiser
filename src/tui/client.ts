/**
 * The TUI's quota data: the server's last snapshot, kept in Solid signals so every surface
 * redraws when it changes. It asks the server over the quota RPC (`snapshot` when a surface
 * shows, `refresh` after a turn), applies every `changed` event, and asks again every minute
 * in case an event was missed. Nothing reaches OpenCode until a surface shows or a turn ends.
 *
 * Each folder's server plugin has its own `serverId`, and OpenCode's TUI asks the folder of the
 * session it shows, so one TUI hears several servers. Revisions count per server: an answer is
 * newer than another of its server by revision, and newer than another server's when it is the
 * newest its own server sent. A new `serverId` for a folder means OpenCode restarted that
 * folder's server: from then on the old one's answers are ignored, and what it said is dropped.
 * A session's model follows its newest answer; its token totals come from the latest call about it.
 *
 * Every TUI on a shared background service hears the `changed` events of every folder, so a TUI
 * takes only the events of the folder it shows (`ownFolderEvents`).
 */
import { createSignal } from "solid-js";
import type { QuotaSnapshot } from "../core/types.js";
import { sanitizeDisplayText } from "../lib/display-sanitize.js";
import {
  QuotaRpc,
  type QuotaRpcRefreshInput,
  type QuotaRpcRefreshReason,
  type QuotaRpcSnapshotOutput,
} from "../rpc.js";

const POLL_INTERVAL_MS = 60_000;
const RPC_TIMEOUT_MS = 60_000;
/** Expire old sessions outside the most recently read unwatched sessions; always keep watched ones. */
const SESSION_VIEW_KEEP_MS = 5 * 60_000;
const SESSION_VIEW_KEEP_COUNT = 20;

/** Without `location`, OpenCode runs the call in its server's own folder. */
export type QuotaRpcCallOptions = { location?: { directory: string }; signal: AbortSignal };

type Methods = (typeof QuotaRpc)["methods"];
/** The type a method's schema carries for TypeScript (`schema<T>` in `rpc.ts`). */
type Carried<Schema> = Schema extends { "~standard": { types?: infer Types } }
  ? NonNullable<Types> extends { output: infer T }
    ? T
    : never
  : never;

/** The quota RPC as OpenCode's TUI client offers it: every method of `QuotaRpc`, and its event. */
export type QuotaRpcClient = {
  [Name in keyof Methods]: (
    input: Carried<Methods[Name]["input"]>,
    options: QuotaRpcCallOptions,
  ) => Promise<Carried<Methods[Name]["output"]>>;
} & {
  events: {
    on(
      name: "changed",
      handler: (event: { location?: { directory: string }; data: QuotaRpcSnapshotOutput }) => void,
      options?: { signal?: AbortSignal },
    ): () => void;
  };
};

/**
 * Where a quota RPC call goes: the TUI's folder. A GUI window (`../gui/`) has a folder only while
 * it shows a session, so it sets `locationOptional`.
 */
export type RpcLocationHost = {
  location?: { directory: string };
  data: { location?: { default: () => { directory: string } } };
  /** True when a call without a folder goes to the server's own folder instead of failing. */
  locationOptional?: boolean;
};

/** What the client needs from the TUI context (or a GUI window). */
export type ClientHost = RpcLocationHost & {
  client: { rpc: (definition: typeof QuotaRpc) => QuotaRpcClient };
  /**
   * When set, a `changed` event is applied only if this answers true for the folder it came from.
   * The TUI and a GUI window hear the events of every folder of their server, so each keeps its
   * folder's only.
   */
  acceptsEventFrom?: (location: { directory: string } | undefined) => boolean;
};

function hostLocation(host: RpcLocationHost): { directory: string } | undefined {
  return host.location ?? host.data.location?.default();
}

/**
 * The `acceptsEventFrom` of a TUI: only events from the folder its calls name, read when each
 * event arrives. An event that names no folder is dropped; the minute poll still updates.
 */
export function ownFolderEvents(
  host: RpcLocationHost,
): (location: { directory: string } | undefined) => boolean {
  return (location) => {
    const own = hostLocation(host);
    return own !== undefined && location?.directory === own.directory;
  };
}

/**
 * Each call names the TUI's folder, so the server uses that folder's settings, and gives up
 * after a minute. The RPC client itself is made per call, never during setup.
 */
export function quotaCallOptions(host: RpcLocationHost): QuotaRpcCallOptions {
  const location = hostLocation(host);
  const signal = AbortSignal.timeout(RPC_TIMEOUT_MS);
  if (location) return { location, signal };
  if (host.locationOptional) return { signal };
  throw new Error("OpenCode gave the TUI no location");
}

/** What a snapshot says only about one session. */
type SessionPart = Pick<
  QuotaSnapshot,
  "currentModelProviderIds" | "currentModelRowPrefixes" | "sessionTokens" | "sourceScope"
>;

type SessionRead = { atMs: number };

/** Where a piece of a snapshot came from: revisions compare only within one server. */
type Heard = { serverId: string; revision: number };

export type QuotaClient = {
  /** The latest snapshot with what is known about `sessionID`; undefined before the first answer. */
  snapshot(sessionID?: string): QuotaSnapshot | undefined;
  /** The Home notice line ("" when there is none). */
  homeLine(): string;
  /** A surface shows `sessionID`: load its part now and on every poll until the returned stop. */
  watch(sessionID?: string): () => void;
  /** Loads the Home notice line now and on every poll until the returned stop. */
  watchHome(): () => void;
  /** Asks the server to refresh; answers the new snapshot, or undefined when the call failed. */
  refresh(reason: QuotaRpcRefreshReason, sessionID?: string): Promise<QuotaSnapshot | undefined>;
  /**
   * Starts the minute poll and allows the `changed` subscription, made with the first call;
   * the returned function stops both and drops the answers to calls made before it.
   */
  start(): () => void;
};

/** RPC calls reject with a plain `{ type, message }` object, not an Error. */
export function rpcErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

/** The toast for a failed call: its reason, cleaned for the terminal. */
export function errorToast(error: unknown, title = "OpenCode Quota") {
  const message = sanitizeDisplayText(rpcErrorMessage(error));
  return { variant: "error", title, message } as const;
}

export function reportFailure(error: unknown): void {
  // OpenCode answers rpc.unavailable when no server plugin registered the quota RPC here.
  const hint =
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "rpc.unavailable"
      ? " (OpenCode Quota's server plugin is not loaded for this folder)"
      : "";
  console.warn(`[opencode-quota] failed to load quota: ${rpcErrorMessage(error)}${hint}`);
}

/**
 * @param onSnapshot called with every snapshot the client takes (from any call or event), so
 *   toasts can announce new reset notices.
 * @param onFailure called when a `snapshot` or `refresh` call made since the last `start()`
 *   fails, so a GUI window can say why it shows nothing or an older snapshot. A call made
 *   through an earlier `host.client` (a server since restarted) reports nothing here.
 */
export function createQuotaClient(
  host: ClientHost,
  onSnapshot: (snapshot: QuotaSnapshot) => void = () => {},
  onFailure: (error: unknown) => void = () => {},
): QuotaClient {
  const [latest, setLatest] = createSignal<QuotaSnapshot>();
  const [sources, setSources] = createSignal<Record<string, QuotaSnapshot>>({});
  const [sessions, setSessions] = createSignal<Record<string, SessionPart>>({});
  const [defaultScope, setDefaultScope] = createSignal<string>();
  const [homeLine, setHomeLine] = createSignal("");
  /** Sessions on screen, with how many surfaces show each. */
  const watched = new Map<string, number>();
  /** Surfaces on screen without a session (the status line on Home). */
  let globalWatchers = 0;
  let homeWatchers = 0;
  let running = false;
  /** Numbers every call; session token totals come only from a later call than the last one. */
  let calls = 0;
  const sessionCalls = new Map<string, number>();
  /** The server and revision each session's model fields came from. */
  const sessionRevisions = new Map<string, Heard>();
  /** Least recently read first, including reads in the same millisecond. */
  const sessionReads = new Map<string, SessionRead>();
  /** Servers that a restart of their folder's server replaced; their answers are ignored. */
  const retiredServers = new Set<string>();
  /** The server that last answered for each folder ("" for answers that name no folder). */
  const folderServers = new Map<string, string>();
  /** The highest revision heard from each server. */
  const newestRevisions = new Map<string, number>();
  /** Bumped when the TUI stops: answers to calls made before then are dropped. */
  let mount = 0;
  /** Snapshot calls on their way, by session ("" for none), with their call numbers. */
  const loading = new Map<string, number>();
  /** The `changed` subscription while running, made with the first snapshot call. */
  let events: AbortController | undefined;

  const rpc = () => host.client.rpc(QuotaRpc);

  function forgetInactiveSessions(): void {
    const cutoff = Date.now() - SESSION_VIEW_KEEP_MS;
    const expired: string[] = [];
    let recent = 0;
    for (const [id, read] of [...sessionReads].reverse()) {
      if (watched.has(id)) continue;
      recent += 1;
      if (recent <= SESSION_VIEW_KEEP_COUNT || read.atMs > cutoff) continue;
      sessionReads.delete(id);
      sessionCalls.delete(id);
      sessionRevisions.delete(id);
      expired.push(id);
    }
    if (expired.length === 0) return;
    setSessions((all) => {
      const kept = { ...all };
      for (const id of expired) delete kept[id];
      return kept;
    });
  }

  function readSession(sessionID?: string): SessionRead | undefined {
    forgetInactiveSessions();
    if (!sessionID) return undefined;
    const read = sessionReads.get(sessionID) ?? { atMs: Date.now() };
    read.atMs = Date.now();
    sessionReads.delete(sessionID);
    sessionReads.set(sessionID, read);
    return read;
  }

  /** A folder's server restarted: drop what the old one said, and ignore it from now on. */
  function retire(serverId: string): void {
    retiredServers.add(serverId);
    newestRevisions.delete(serverId);
    for (const [folder, server] of folderServers) {
      if (server === serverId) folderServers.delete(folder);
    }
    for (const [sessionID, heard] of sessionRevisions) {
      if (heard.serverId === serverId) sessionRevisions.delete(sessionID);
    }
    if (Object.values(sources()).some((source) => source.serverId === serverId)) {
      setSources((all) =>
        Object.fromEntries(
          Object.entries(all).filter(([, source]) => source.serverId !== serverId),
        ),
      );
    }
  }

  /**
   * `call` numbers the request a session's part came from. `folder` is the folder the call asked,
   * or the one an event names ("" for none).
   */
  function apply(
    snapshot: QuotaSnapshot,
    session?: { id?: string; call: number; notices?: boolean; read?: SessionRead },
    folder = "",
  ): void {
    forgetInactiveSessions();
    const {
      sessionID: snapshotSessionID,
      currentModelProviderIds,
      currentModelRowPrefixes,
      sessionTokens,
      ...shared
    } = snapshot;
    if (retiredServers.has(shared.serverId)) return;
    // Another server for the same folder: OpenCode restarted it, and its revisions start over.
    // Another folder's server is not a restart; both keep answering.
    const before = folderServers.get(folder);
    if (before !== undefined && before !== shared.serverId) retire(before);
    folderServers.set(folder, shared.serverId);
    const heard = newestRevisions.get(shared.serverId);
    const newestOfItsServer = heard === undefined || heard < shared.revision;
    if (newestOfItsServer) newestRevisions.set(shared.serverId, shared.revision);
    // An answer that left before a newer snapshot of its server arrived must not undo it.
    const newerThan = (other: Heard | undefined): boolean =>
      !other ||
      (other.serverId === shared.serverId ? other.revision < shared.revision : newestOfItsServer);
    if (newerThan(latest())) setLatest(shared);
    const scope = shared.sourceScope ?? "";
    if (newerThan(sources()[scope])) {
      setSources((all) => ({ ...all, [scope]: shared }));
    }
    if (session && !session.id) setDefaultScope(scope);
    const sessionID = session?.id ?? snapshotSessionID;
    // An old event or a late answer cannot recreate an expired session's records.
    const read = sessionID ? sessionReads.get(sessionID) : undefined;
    if (sessionID && read && (!session || session.read === read)) {
      const newerCall = session && session.call > (sessionCalls.get(sessionID) ?? 0);
      const newerModel = newerThan(sessionRevisions.get(sessionID));
      if (newerCall) sessionCalls.set(sessionID, session.call);
      if (newerModel) {
        sessionRevisions.set(sessionID, { serverId: shared.serverId, revision: shared.revision });
      }
      setSessions((all) => ({
        ...all,
        [sessionID]: {
          ...all[sessionID],
          ...(newerModel
            ? { sourceScope: shared.sourceScope, currentModelProviderIds, currentModelRowPrefixes }
            : {}),
          ...(newerCall ? { sessionTokens } : {}),
        },
      }));
    }
    // Settings are shared; reset notices, like rows, belong only to sources this TUI uses.
    const active = [...watched.keys()].some(
      (id) => sessions()[id] && (sessions()[id].sourceScope ?? "") === scope,
    );
    const requested =
      session?.notices && (!session.id || (sessions()[session.id]?.sourceScope ?? "") === scope);
    onSnapshot(
      requested || active || (globalWatchers > 0 && scope === (defaultScope() ?? ""))
        ? snapshot
        : { ...snapshot, resetNotices: [] },
    );
  }

  function subscribe(): void {
    if (!running || events) return;
    events = new AbortController();
    const signal = events.signal;
    try {
      rpc().events.on(
        "changed",
        (event) => {
          if (signal.aborted) return;
          if (host.acceptsEventFrom && !host.acceptsEventFrom(event.location)) return;
          apply(event.data.snapshot, undefined, event.location?.directory ?? "");
        },
        { signal },
      );
    } catch (error) {
      // The poll still updates every minute.
      reportFailure(error);
    }
  }

  function load(sessionID?: string): void {
    // The sidebar and the status line of one session ask together; one call answers both.
    const key = sessionID ?? "";
    if (loading.has(key)) return;
    const read = readSession(sessionID);
    const call = ++calls;
    const at = mount;
    const client = host.client;
    loading.set(key, call);
    // A call that outlives its time limit without settling (OpenCode has kept one open for an
    // hour) no longer holds the session's place: the next poll asks again. An answer it still
    // brings is ordered like any other.
    const release = setTimeout(() => {
      if (loading.get(key) === call) loading.delete(key);
    }, RPC_TIMEOUT_MS);
    subscribe();
    let request: Promise<QuotaRpcSnapshotOutput>;
    let folder = "";
    try {
      const options = quotaCallOptions(host);
      folder = options.location?.directory ?? "";
      request = rpc().snapshot(sessionID ? { sessionID } : {}, options);
    } catch (error) {
      // A client without the RPC, or no folder to name: fail like a rejected call.
      request = Promise.reject(error);
    }
    request
      .then((output) => {
        if (at === mount) apply(output.snapshot, { id: sessionID, call, read }, folder);
      })
      .catch((error) => {
        if (at === mount && host.client === client) onFailure(error);
        reportFailure(error);
      })
      .finally(() => {
        clearTimeout(release);
        if (loading.get(key) === call) loading.delete(key);
      });
  }

  function loadHomeLine(): void {
    const at = mount;
    rpc()
      .notices({}, quotaCallOptions(host))
      .then((output) => {
        if (at === mount) setHomeLine(output.homeLine);
      })
      .catch(reportFailure);
  }

  function snapshot(sessionID?: string): QuotaSnapshot | undefined {
    const shared = latest();
    if (!shared) return undefined;
    const part = sessionID ? sessions()[sessionID] : undefined;
    const read = sessionID ? sessionReads.get(sessionID) : undefined;
    if (sessionID && read) {
      read.atMs = Date.now();
      sessionReads.delete(sessionID);
      sessionReads.set(sessionID, read);
    }
    if (sessionID && !part && shared.sourceScope) return undefined;
    const scope = part ? (part.sourceScope ?? "") : (defaultScope() ?? shared.sourceScope ?? "");
    const source = sources()[scope];
    if (!source) return undefined;
    const { sourceScope: _scope, ...common } = shared;
    return {
      ...common,
      providers: source.providers,
      resetNotices: source.resetNotices,
      ...(source.sourceScope ? { sourceScope: source.sourceScope } : {}),
      ...part,
    };
  }

  function poll(): void {
    forgetInactiveSessions();
    if (globalWatchers > 0) load();
    for (const sessionID of watched.keys()) load(sessionID);
    if (homeWatchers > 0) loadHomeLine();
  }

  return {
    snapshot,
    homeLine,

    watch(sessionID) {
      if (!sessionID) {
        globalWatchers += 1;
        load();
        return () => {
          globalWatchers -= 1;
        };
      }
      watched.set(sessionID, (watched.get(sessionID) ?? 0) + 1);
      load(sessionID);
      return () => {
        const count = (watched.get(sessionID) ?? 1) - 1;
        if (count > 0) watched.set(sessionID, count);
        else watched.delete(sessionID);
      };
    },

    watchHome() {
      homeWatchers += 1;
      loadHomeLine();
      return () => {
        homeWatchers -= 1;
      };
    },

    async refresh(reason, sessionID) {
      const read = readSession(sessionID);
      const call = ++calls;
      const at = mount;
      const client = host.client;
      try {
        const input: QuotaRpcRefreshInput = sessionID ? { reason, sessionID } : { reason };
        subscribe();
        const options = quotaCallOptions(host);
        const output = await rpc().refresh(input, options);
        if (at !== mount) return undefined;
        apply(
          output.snapshot,
          { id: sessionID, call, notices: true, read },
          options.location?.directory ?? "",
        );
        return snapshot(sessionID);
      } catch (error) {
        if (at === mount && host.client === client) onFailure(error);
        reportFailure(error);
        return undefined;
      }
    },

    start() {
      running = true;
      // After a reconnect, the surfaces already on screen ask again at once.
      poll();
      const timer = setInterval(poll, POLL_INTERVAL_MS);
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        running = false;
        mount += 1;
        loading.clear();
        events?.abort();
        events = undefined;
        clearInterval(timer);
      };
    },
  };
}
