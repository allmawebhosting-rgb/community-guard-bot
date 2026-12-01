import { afterEach, describe, expect, it, vi } from "vitest";
import {
  messageRequestsDeviceLocation,
  requestDeviceLocation,
  resetDeviceLocationSessionForTests,
  watchGrantedDeviceLocation,
} from "./device-location";

afterEach(() => {
  resetDeviceLocationSessionForTests();
  vi.unstubAllGlobals();
});

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function stubGeo(options: {
  permission?: "granted" | "denied" | "prompt" | "throw" | "missing";
  getCurrentPosition?: Geolocation["getCurrentPosition"];
  watchPosition?: Geolocation["watchPosition"];
}) {
  const getCurrentPosition = options.getCurrentPosition ?? vi.fn();
  const watchPosition = options.watchPosition ?? vi.fn(() => 7);
  const clearWatch = vi.fn();
  const query =
    options.permission === "throw"
      ? vi.fn(async () => {
          throw new Error("unsupported");
        })
      : vi.fn(async () => ({ state: options.permission }));
  vi.stubGlobal("navigator", {
    geolocation: { getCurrentPosition, watchPosition, clearWatch },
    permissions: options.permission && options.permission !== "missing" ? { query } : undefined,
  });
  return { getCurrentPosition, watchPosition, clearWatch, query };
}

describe("watchGrantedDeviceLocation", () => {
  it("does not request location when permission is still a prompt", async () => {
    const geo = stubGeo({ permission: "prompt" });
    const stop = watchGrantedDeviceLocation(() => undefined);
    await flush();
    expect(geo.watchPosition).not.toHaveBeenCalled();
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    stop();
  });

  it("does not request location when the Permissions API is missing or throws", async () => {
    const missing = stubGeo({ permission: "missing" });
    const stopMissing = watchGrantedDeviceLocation(() => undefined);
    await flush();
    expect(missing.watchPosition).not.toHaveBeenCalled();
    stopMissing();

    resetDeviceLocationSessionForTests();
    const thrown = stubGeo({ permission: "throw" });
    const stopThrown = watchGrantedDeviceLocation(() => undefined);
    await flush();
    expect(thrown.watchPosition).not.toHaveBeenCalled();
    stopThrown();
  });

  it("does not request location when permission is denied", async () => {
    const geo = stubGeo({ permission: "denied" });
    const stop = watchGrantedDeviceLocation(() => undefined);
    await flush();
    expect(geo.watchPosition).not.toHaveBeenCalled();
    stop();
  });

  it("watches silently when permission was already granted", async () => {
    const geo = stubGeo({ permission: "granted" });
    const stop = watchGrantedDeviceLocation(() => undefined);
    await flush();
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    stop();
    expect(geo.clearWatch).toHaveBeenCalledWith(7);
  });
});

describe("requestDeviceLocation", () => {
  it("asks once for an explicit action and shares that request", async () => {
    const getCurrentPosition = vi.fn((success: PositionCallback) => {
      success({
        coords: { latitude: 0.47, longitude: 33.2, accuracy: 12 },
      } as GeolocationPosition);
    });
    stubGeo({ permission: "prompt", getCurrentPosition });
    const [first, second] = await Promise.all([requestDeviceLocation(), requestDeviceLocation()]);
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(first?.latitude).toBeCloseTo(0.47);
    expect(second?.longitude).toBeCloseTo(33.2);
  });

  it("does not call the API again after a denial in this session", async () => {
    const getCurrentPosition = vi.fn(
      (_success: PositionCallback, error?: PositionErrorCallback) => {
        error?.({ code: 1 } as GeolocationPositionError);
      },
    );
    stubGeo({ permission: "prompt", getCurrentPosition });
    await expect(requestDeviceLocation()).resolves.toBeNull();
    await expect(requestDeviceLocation()).resolves.toBeNull();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  });
});

describe("messageRequestsDeviceLocation", () => {
  it("matches nearby search and SOS, not ordinary chat", () => {
    expect(messageRequestsDeviceLocation("Find the nearest hospital.")).toBe(true);
    expect(messageRequestsDeviceLocation("Find help near me")).toBe(true);
    expect(messageRequestsDeviceLocation("Show me nearby help and resources in my area.")).toBe(
      true,
    );
    expect(messageRequestsDeviceLocation("Where is the nearest police station?")).toBe(true);
    expect(messageRequestsDeviceLocation("This is an emergency. I need help right now.")).toBe(
      true,
    );
    expect(messageRequestsDeviceLocation("I want to report a crime")).toBe(false);
    expect(messageRequestsDeviceLocation("Book an appointment at the hospital")).toBe(false);
    expect(messageRequestsDeviceLocation("hello")).toBe(false);
    expect(messageRequestsDeviceLocation("")).toBe(false);
  });
});
