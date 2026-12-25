import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PilotVUpdateCard from "./PilotVUpdateCard";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.mock("../../../../utils/api", () => ({ authenticatedFetch: mockFetch }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const key = (name: string) => `settingsPage.about.updateCard.${name}`;

beforeEach(() => {
  mockFetch.mockImplementation(async (url: string, options: RequestInit = {}) => {
    const method = options.method || "GET";
    if (url === "/api/pilotv/update-mode" && method === "GET") {
      return jsonResponse({ mode: "manual", modes: ["manual", "auto"] });
    }
    if (url === "/api/pilotv/update-mode" && method === "PUT") {
      const body = JSON.parse(String(options.body || "{}"));
      return jsonResponse({ mode: body.mode });
    }
    if (url === "/api/update/info") {
      return jsonResponse({ current: { tagName: "v2026.12.25", sourceSha: "a".repeat(40) } });
    }
    if (url === "/api/update/status") {
      return jsonResponse({ updateInProgress: false, currentUpdateId: null, lastUpdateResult: null });
    }
    if (url === "/api/update/check") {
      return jsonResponse({
        source: "github-releases",
        mode: "web",
        hasUpdate: true,
        canUpdate: true,
        reason: null,
        latest: { tagName: "v2027.01.01", sourceSha: "b".repeat(40) },
      });
    }
    if (url === "/api/update/apply") {
      return new Response(
        [
          JSON.stringify({ stage: "progress", status: "running", message: "Cloning release" }),
          JSON.stringify({ stage: "complete", status: "success", message: "Update prepared. Restart to apply." }),
        ].join("\n") + "\n",
        { status: 200, headers: { "content-type": "application/x-ndjson" } },
      );
    }
    if (url === "/api/update/restart") {
      return jsonResponse({ status: "accepted", restartMode: "supervisor" }, 202);
    }
    return jsonResponse({ state: "pending" });
  });
});

afterEach(() => {
  cleanup();
  mockFetch.mockReset();
  delete window.PilotVApp;
});

describe("PilotVUpdateCard", () => {
  it("opens the native app update dialog from the app section", async () => {
    window.PilotVApp = { showAppUpdate: vi.fn() };
    render(<PilotVUpdateCard />);
    const button = await screen.findByRole("button", { name: new RegExp(key("app.open")) });
    fireEvent.click(button);
    expect(window.PilotVApp.showAppUpdate).toHaveBeenCalledTimes(1);
  });

  it("switches the PC update mode through the backend", async () => {
    render(<PilotVUpdateCard />);
    const auto = await screen.findByRole("button", { name: key("pc.modeAuto") });
    fireEvent.click(auto);
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/pilotv/update-mode",
        expect.objectContaining({ method: "PUT", body: JSON.stringify({ mode: "auto" }) }),
      );
    });
    await waitFor(() => expect(auto.getAttribute("aria-pressed")).toBe("true"));
  });

  it("checks, applies a streamed update, and requests a restart", async () => {
    render(<PilotVUpdateCard />);
    expect(await screen.findByText("v2026.12.25")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: new RegExp(key("pc.check")) }));
    expect(await screen.findByText("v2027.01.01")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: new RegExp(key("pc.apply")) }));
    const restart = await screen.findByRole("button", { name: new RegExp(key("pc.restart")) });
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/update/apply",
      expect.objectContaining({ method: "POST" }),
    );

    fireEvent.click(restart);
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/update/restart",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });
});
