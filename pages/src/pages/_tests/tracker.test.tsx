import "@testing-library/jest-dom/vitest";

import type React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { sampleLiveTrackerStateMessage } from "@guilty-spark/shared/live-tracker/fakes/data";
import { aFakeLiveTrackerScenarioWith } from "../../services/live-tracker/fakes/scenario";
import { aFakeLiveTrackerServiceWith } from "../../services/live-tracker/fakes/live-tracker.fake";
import { aFakeMatchAnalyticsServiceWith } from "../../services/stats/fakes/match-analytics.fake";
import { aFakeSeriesMatchesServiceWith } from "../../services/series-matches/fakes/series-matches.fake";
import { aFakeLivePreSeriesServiceWith } from "../../services/live-pre-series/fakes/live-pre-series.fake";
import type { Services } from "../../apps/live-tracker/services";

// Mock TeamIcon to avoid PNG import issues in tests
vi.mock("../../components/icons/team-icon", () => ({
  TeamIcon: (): React.ReactNode => <div data-testid="team-icon">Team</div>,
}));

import { LiveTrackerApp } from "../../apps/live-tracker/create";
import * as servicesInstaller from "../../apps/live-tracker/services";

describe("/tracker page wiring", () => {
  it.each([
    ["legacy", "none"],
    ["legacy", "scroll"],
    ["legacy", "hashchange"],
    ["legacy", "wheel"],
    ["canonical", "none"],
    ["canonical", "scroll"],
    ["canonical", "hashchange"],
    ["canonical", "wheel"],
  ])("handles %s startup with a %s event", async (route, event) => {
    const scrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, "scrollY");
    const scroll = vi.fn<Element["scrollIntoView"]>();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scroll });
    const originalUrl = window.location.href;
    const { matchId } = Preconditions.checkExists(sampleLiveTrackerStateMessage.data.matchSummaries[0]);
    const identity = route === "canonical" ? { type: "team" as const, guildId: "1", queueNumber: "3" } : undefined;
    const path = identity == null ? "/tracker?server=1&queue=3" : "/stats/discord/1/3";
    window.history.replaceState({}, "", `${path}#${matchId}`);
    const services: Services = {
      liveTrackerService: aFakeLiveTrackerServiceWith({
        scenario: aFakeLiveTrackerScenarioWith({ frames: [sampleLiveTrackerStateMessage] }),
      }),
      matchAnalyticsService: aFakeMatchAnalyticsServiceWith(),
      seriesMatchesService: aFakeSeriesMatchesServiceWith(),
      livePreSeriesService: aFakeLivePreSeriesServiceWith(),
    };
    let releaseServices: ((services: Services) => void) | undefined;
    const install = vi.spyOn(servicesInstaller, "installServices").mockImplementation(
      async () =>
        new Promise((resolve) => {
          releaseServices = resolve;
        }),
    );
    try {
      render(<LiveTrackerApp apiHost="http://example.local" identity={identity} />);
      await waitFor(() => {
        expect(install).toHaveBeenCalledOnce();
      });
      if (event === "scroll") {
        Object.defineProperty(window, "scrollY", { configurable: true, value: 120 });
        fireEvent.scroll(window);
      } else if (event === "hashchange") {
        fireEvent(window, new Event("hashchange"));
      } else if (event === "wheel") {
        fireEvent.wheel(window);
      }
      act(() => {
        Preconditions.checkExists(releaseServices)(services);
      });
      await waitFor(() => {
        expect(document.getElementById(matchId)).toBeInTheDocument();
      });
      if (event === "wheel") {
        expect(scroll).not.toHaveBeenCalled();
        cleanup();
        render(<LiveTrackerApp apiHost="http://example.local" identity={identity} />);
        await waitFor(() => {
          expect(install).toHaveBeenCalledTimes(2);
        });
        act(() => {
          Preconditions.checkExists(releaseServices)(services);
        });
        await waitFor(() => {
          expect(document.getElementById(matchId)).toBeInTheDocument();
          expect(scroll).toHaveBeenCalledOnce();
        });
      } else {
        expect(scroll).toHaveBeenCalledOnce();
        expect(scroll.mock.instances[0]).toBe(document.getElementById(matchId));
      }
    } finally {
      cleanup();
      install.mockRestore();
      window.history.replaceState({}, "", originalUrl);
      if (scrollYDescriptor == null) {
        Reflect.deleteProperty(window, "scrollY");
      } else {
        Object.defineProperty(window, "scrollY", scrollYDescriptor);
      }
      if (scrollDescriptor == null) {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      } else {
        Object.defineProperty(Element.prototype, "scrollIntoView", scrollDescriptor);
      }
    }
  });

  it("boots the tracker island via the services installer", async () => {
    window.history.pushState({}, "", "/tracker?server=1&queue=3");

    render(<LiveTrackerApp apiHost="http://example.local" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Queue\s*#\s*\d+ Live Tracker/i })).toBeInTheDocument();
    });

    expect(screen.getByText(/Dog\s*Crew/i)).toBeInTheDocument();
    expect(screen.getByText(/Status/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText(/Series overview/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/Waiting for first match to complete/i)).toBeInTheDocument();
  });

  it("uses canonical identity instead of conflicting legacy parameters without changing the URL", async () => {
    const services = await servicesInstaller.installServices("http://example.local");
    const connect = vi.spyOn(services.liveTrackerService, "connect");
    const install = vi.spyOn(servicesInstaller, "installServices").mockResolvedValue(services);
    const url = "/stats/discord/123/5?server=999&queue=9&viewMode=wide#matches";
    window.history.pushState({}, "", url);

    try {
      render(
        <LiveTrackerApp apiHost="http://example.local" identity={{ type: "team", guildId: "123", queueNumber: "5" }} />,
      );
      await waitFor(() => {
        expect(connect).toHaveBeenCalledWith({ type: "team", guildId: "123", queueNumber: "5" });
      });
      expect(window.location.pathname + window.location.search + window.location.hash).toBe(url);
    } finally {
      install.mockRestore();
      connect.mockRestore();
    }
  });
});
