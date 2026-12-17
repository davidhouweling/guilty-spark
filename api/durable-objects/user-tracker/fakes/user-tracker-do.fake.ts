import type {
  UserTrackerAutoStartResponse,
  UserTrackerStatusResponse,
  UserTrackerViewStateResponse,
} from "@guilty-spark/shared/contracts/durable-objects/user-tracker/management";
import type { UserTrackerNudgeResponse } from "@guilty-spark/shared/contracts/durable-objects/user-tracker/nudge";
import { vi } from "vitest";
import type { UserTrackerDO } from "../user-tracker-do";
import { aFakeDurableObjectId } from "../../../base/fakes/do.fake";

export interface FakeUserTrackerDOOpts {
  statusResponse?: UserTrackerStatusResponse;
  viewStateResponse?: UserTrackerViewStateResponse;
  autoStartResponse?: UserTrackerAutoStartResponse;
  nudgeResponse?: UserTrackerNudgeResponse;
  shouldThrowError?: boolean;
  errorMessage?: string;
}

export type FakeUserTrackerDO = DurableObjectStub<UserTrackerDO> & Rpc.DurableObjectBranded;

export function aFakeUserTrackerDOWith(opts: FakeUserTrackerDOOpts = {}): FakeUserTrackerDO {
  const statusResponse: UserTrackerStatusResponse = opts.statusResponse ?? { state: null };
  const viewStateResponse: UserTrackerViewStateResponse = opts.viewStateResponse ?? { state: null };
  const autoStartResponse: UserTrackerAutoStartResponse = opts.autoStartResponse ?? { success: true };
  const nudgeResponse: UserTrackerNudgeResponse = opts.nudgeResponse ?? { success: true };
  const { shouldThrowError = false, errorMessage = "Fake DO error" } = opts;

  const fetchMock: FakeUserTrackerDO["fetch"] = async (input) => {
    if (shouldThrowError) {
      throw new Error(errorMessage);
    }

    let urlString: string;
    if (typeof input === "string") {
      urlString = input;
    } else if (input instanceof URL) {
      urlString = input.href;
    } else {
      urlString = input.url;
    }

    const path = new URL(urlString).pathname;

    switch (path) {
      case "/status": {
        return Promise.resolve(
          new Response(JSON.stringify(statusResponse), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      case "/view-state": {
        return Promise.resolve(
          new Response(JSON.stringify(viewStateResponse), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      case "/nudge": {
        return Promise.resolve(
          new Response(JSON.stringify(nudgeResponse), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      case "/auto-start": {
        return Promise.resolve(
          new Response(JSON.stringify(autoStartResponse), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      case "/settings-changed": {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      case "/websocket": {
        return Promise.resolve(new Response(null, { status: 200, headers: { "x-fake-upgrade": "websocket" } }));
      }
      default: {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
    }
  };

  return {
    ["__DURABLE_OBJECT_BRAND"]: undefined as never,
    fetch: fetchMock,
    addSourceReference: vi.fn<FakeUserTrackerDO["addSourceReference"]>(() => {
      throw new Error("Source coordination not supported in fake");
    }),
    selectSourceReference: vi.fn<FakeUserTrackerDO["selectSourceReference"]>(() => {
      throw new Error("Source coordination not supported in fake");
    }),
    hasSourceReference: vi.fn<FakeUserTrackerDO["hasSourceReference"]>(() => {
      throw new Error("Source coordination not supported in fake");
    }),
    removeSourceReference: vi.fn<FakeUserTrackerDO["removeSourceReference"]>(() => {
      throw new Error("Source coordination not supported in fake");
    }),
    getSourceCoordination: vi.fn<FakeUserTrackerDO["getSourceCoordination"]>(() => {
      throw new Error("Source coordination not supported in fake");
    }),
    selectPlayerTracker: vi.fn<FakeUserTrackerDO["selectPlayerTracker"]>(() => {
      throw new Error("Player selection not supported in fake");
    }),
    initializeOwner: vi.fn<FakeUserTrackerDO["initializeOwner"]>(async () => Promise.resolve()),
    getExplicitSelection: vi.fn<FakeUserTrackerDO["getExplicitSelection"]>(async () => Promise.resolve(null)),
    connect: (): Socket => {
      throw new Error("Socket connections not supported in fake");
    },
    id: aFakeDurableObjectId(),
  };
}
