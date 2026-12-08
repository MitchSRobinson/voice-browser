import { desktopCapturer, type Session } from "electron";

const ALLOWED_PERMISSIONS = new Set([
  "media",
  "display-capture",
  "notifications",
  "fullscreen",
  "clipboard-read",
  "clipboard-sanitized-write",
  "speaker-selection",
  "window-management",
]);

/**
 * Makes sites treat the browser like Chrome and lets meetings use the
 * microphone, camera and screen without a click, since this is driven by voice.
 */
export function configureSession(session: Session): void {
  // Google sign-in refuses user agents that name Electron.
  session.setUserAgent(session.getUserAgent().replace(/\s(Electron|voice-browser)\/\S+/g, ""));
  session.setPermissionRequestHandler((_webContents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
  session.setPermissionCheckHandler((_webContents, permission) => ALLOWED_PERMISSIONS.has(permission));
  session.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ["screen"] })
      .then((sources) => callback(sources[0] ? { video: sources[0] } : null))
      .catch((err: unknown) => {
        console.warn(`Screen share refused: ${err instanceof Error ? err.message : String(err)}`);
        callback(null);
      });
  });
}
