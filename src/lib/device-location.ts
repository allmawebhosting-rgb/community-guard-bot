/**
 * Browser geolocation for chat and SOS.
 *
 * Opening a chat or focusing the composer must not call the Geolocation API:
 * a pending watch is what makes the permission prompt appear on load and again
 * on the next tap after "Never allow". Ask only from an explicit action
 * (share location, find hospital / nearby help, SOS), and after one denial in
 * this page session do not call the API again.
 */

export type DeviceFix = {
  latitude: number;
  longitude: number;
  accuracy: number;
};

let deniedThisSession = false;
let grantedThisSession = false;
let inflight: Promise<DeviceFix | null> | null = null;

export function locationDeniedThisSession() {
  return deniedThisSession;
}

export function markLocationDenied() {
  deniedThisSession = true;
  grantedThisSession = false;
}

export function markLocationGranted() {
  grantedThisSession = true;
  deniedThisSession = false;
}

export function resetDeviceLocationSessionForTests() {
  deniedThisSession = false;
  grantedThisSession = false;
  inflight = null;
}

export async function readGeolocationPermission(): Promise<
  "granted" | "denied" | "prompt" | "unknown"
> {
  if (deniedThisSession) return "denied";
  if (typeof navigator === "undefined" || !navigator.geolocation) return "unknown";
  const permissions = navigator.permissions;
  if (!permissions?.query) return grantedThisSession ? "granted" : "unknown";
  try {
    const status = await permissions.query({ name: "geolocation" });
    if (status.state === "denied") {
      markLocationDenied();
      return "denied";
    }
    if (status.state === "granted") {
      markLocationGranted();
      return "granted";
    }
    if (status.state === "prompt") return "prompt";
    return "unknown";
  } catch {
    return grantedThisSession ? "granted" : "unknown";
  }
}

/** True only when a watch will not raise a permission prompt. */
export async function canWatchLocationSilently(): Promise<boolean> {
  if (deniedThisSession) return false;
  if (grantedThisSession) return true;
  return (await readGeolocationPermission()) === "granted";
}

function beginDeviceFix(): Promise<DeviceFix | null> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value: DeviceFix | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    navigator.geolocation.getCurrentPosition(
      (position) => {
        markLocationGranted();
        finish({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy,
        });
      },
      (error) => {
        if (error?.code === 1) markLocationDenied();
        finish(null);
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 },
    );
  });
}

/**
 * One in-flight browser request per page. Concurrent callers share it so a
 * second tap (or a focus that races the first prompt) cannot open another
 * permission dialog. A denial sticks for the rest of the session.
 */
export function requestDeviceLocation(timeoutMs = 12_000): Promise<DeviceFix | null> {
  if (deniedThisSession) return Promise.resolve(null);
  if (typeof navigator === "undefined" || !navigator.geolocation) return Promise.resolve(null);
  const pending =
    inflight ??
    (inflight = beginDeviceFix().finally(() => {
      inflight = null;
    }));
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), timeoutMs);
    void pending.then((fix) => {
      window.clearTimeout(timer);
      resolve(fix);
    });
  });
}

/**
 * Keeps a watch only when the user has already allowed location.
 * Never calls watchPosition while the permission is still "prompt".
 */
export function watchGrantedDeviceLocation(onUpdate: (fix: DeviceFix) => void): () => void {
  let watchId: number | null = null;
  let cancelled = false;
  void canWatchLocationSilently().then((allowed) => {
    if (!allowed || cancelled || typeof navigator === "undefined" || !navigator.geolocation) return;
    watchId = navigator.geolocation.watchPosition(
      (position) => {
        markLocationGranted();
        onUpdate({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy,
        });
      },
      (error) => {
        if (error?.code === 1) markLocationDenied();
      },
      { enableHighAccuracy: true, maximumAge: 60_000, timeout: 20_000 },
    );
  });
  return () => {
    cancelled = true;
    if (watchId != null && typeof navigator !== "undefined" && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchId);
    }
  };
}

/**
 * User-initiated nearby search or SOS. Ordinary chat, including focusing the
 * composer, must not match.
 */
export function messageRequestsDeviceLocation(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (
    /\b(share my (?:current )?location|use my (?:gps|location)|send my location)\b/i.test(value)
  ) {
    return true;
  }
  if (/\b(nearby help|help nearby|help near me|near me|around me)\b/i.test(value)) return true;
  if (
    /\b(find|nearest|closest|locate|where(?:'s| is))\b/i.test(value) &&
    /\b(hospitals?|clinics?|police|pharmac(?:y|ies)|doctors?|ambulance|fire station|help)\b/i.test(
      value,
    )
  ) {
    return true;
  }
  if (/\b(this is an emergency|emergency sos)\b/i.test(value)) return true;
  return false;
}
