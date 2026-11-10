import { describe, expect, it, vi } from "vite-plus/test";
import type { QuotaSnapshot } from "../src/core/types.js";
import { createQuotaClient } from "../src/tui/client.js";

const NOW = Date.parse("2026-10-10T12:00:00.000Z");

function snapshot(
  serverId: string,
  revision: number,
  extra: Partial<QuotaSnapshot> = {},
): QuotaSnapshot {
  return {
    version: 6,
    providers: [],
    resetNotices: [],
    generatedAtMs: NOW,
    serverId,
    revision,
    // Two folders with the same credentials, as two folders of one user usually are.
    sourceScope: "same-credentials",
    ...extra,
  };
}

/**
 * A TUI whose sessions come from two folders. OpenCode's TUI asks the folder of the session it
 * shows (`show`), and each folder's server plugin has its own `serverId`. Calls wait until the
 * test answers them.
 */
function twoFolders() {
  let current = "C:/Y";
  const waiting: Array<(answer: QuotaSnapshot) => void> = [];
  const call = () =>
    new Promise<{ snapshot: QuotaSnapshot }>((resolve) =>
      waiting.push((answer) => resolve({ snapshot: answer })),
    );
  const rpc = {
    snapshot: vi.fn(call),
    refresh: vi.fn(call),
    notices: vi.fn(async () => ({ homeLine: "" })),
    events: { on: vi.fn(() => () => {}) },
  };
  const host = {
    get location() {
      return { directory: current };
    },
    data: {},
    client: { rpc: () => rpc },
  };
  return {
    client: createQuotaClient(host as unknown as Parameters<typeof createQuotaClient>[0]),
    rpc,
    show(directory: string) {
      current = directory;
    },
    answer: (index: number, answer: QuotaSnapshot) => waiting[index]?.(answer),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("TUI quota client with sessions from several folders", () => {
  it("keeps answering a folder's sessions after a session of another folder was shown", async () => {
    const { client, rpc, show, answer } = twoFolders();
    const stop = client.start();

    client.watch("ses_Y1");
    answer(0, snapshot("server-Y", 1, { sessionID: "ses_Y1" }));
    await settle();
    show("C:/X");
    client.watch("ses_X1");
    answer(1, snapshot("server-X", 1, { sessionID: "ses_X1" }));
    await settle();

    // Back in folder Y, a session this TUI has not shown before gets its answer.
    show("C:/Y");
    client.watch("ses_Y2");
    expect(rpc.snapshot).toHaveBeenCalledTimes(3);
    answer(2, snapshot("server-Y", 2, { sessionID: "ses_Y2" }));
    await settle();
    expect(client.snapshot("ses_Y2")).toMatchObject({ serverId: "server-Y", revision: 2 });
    expect(client.snapshot("ses_X1")).toBeDefined();
    expect(client.snapshot("ses_Y1")).toBeDefined();
    stop();
  });

  it("still ignores the old server of a folder whose server restarted, and only that one", async () => {
    const { client, show, answer } = twoFolders();
    const stop = client.start();

    client.watch("ses_Y1");
    answer(0, snapshot("server-Y", 5, { sessionID: "ses_Y1" }));
    await settle();
    show("C:/X");
    client.watch("ses_X1");
    answer(1, snapshot("server-X", 1, { sessionID: "ses_X1" }));
    await settle();

    show("C:/Y");
    const late = client.refresh("turn", "ses_Y1");
    client.watch("ses_Y2");
    // Folder Y's server restarted before the old one answered the refresh.
    answer(3, snapshot("server-Y2", 1, { sessionID: "ses_Y2" }));
    await settle();
    answer(
      2,
      snapshot("server-Y", 6, {
        sessionID: "ses_Y1",
        sessionTokens: { input: 999, cachedInput: 0, output: 0 },
      }),
    );
    await late;
    expect(client.snapshot("ses_Y2")).toMatchObject({ serverId: "server-Y2", revision: 1 });
    expect(client.snapshot("ses_Y1")?.sessionTokens).toBeUndefined();

    // Folder X's server was not restarted: its answers still count.
    show("C:/X");
    client.watch("ses_X2");
    answer(4, snapshot("server-X", 2, { sessionID: "ses_X2" }));
    await settle();
    expect(client.snapshot("ses_X2")).toMatchObject({ serverId: "server-X", revision: 2 });
    stop();
  });

  it("orders answers by revision within each server, and takes another server's newest", async () => {
    const { client, show, answer } = twoFolders();
    const stop = client.start();

    client.watch();
    answer(0, snapshot("server-Y", 10));
    await settle();

    show("C:/X");
    const older = client.refresh("turn");
    const newer = client.refresh("turn");
    answer(2, snapshot("server-X", 4));
    await newer;
    // Folder X's revisions are not compared with folder Y's.
    expect(client.snapshot()).toMatchObject({ serverId: "server-X", revision: 4 });
    answer(1, snapshot("server-X", 3));
    await older;
    // A late, older answer of the same server does not undo a newer one.
    expect(client.snapshot()).toMatchObject({ serverId: "server-X", revision: 4 });

    show("C:/Y");
    const back = client.refresh("turn");
    answer(3, snapshot("server-Y", 11));
    await back;
    expect(client.snapshot()).toMatchObject({ serverId: "server-Y", revision: 11 });
    stop();
  });

  it("asks again once a call outlives its time limit without settling", async () => {
    vi.useFakeTimers();
    const { client, rpc, answer } = twoFolders();
    const stop = client.start();

    // OpenCode keeps this call open and never answers it.
    client.watch("ses_Y1");
    expect(rpc.snapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rpc.snapshot).toHaveBeenCalledTimes(1);

    // The minute polls after the time limit ask again.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(rpc.snapshot).toHaveBeenCalledTimes(2);
    answer(1, snapshot("server-Y", 2, { sessionID: "ses_Y1" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.snapshot("ses_Y1")).toMatchObject({ serverId: "server-Y", revision: 2 });

    // The stuck call's late answer does not undo the newer one.
    answer(0, snapshot("server-Y", 1, { sessionID: "ses_Y1" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.snapshot("ses_Y1")).toMatchObject({ revision: 2 });
    stop();
  });
});
