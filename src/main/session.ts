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

/** A plain Chrome user agent, with nothing that names Electron or this app. */
export const CHROME_USER_AGENT = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

/**
 * Makes sites treat the browser like Chrome and lets meetings use the
 * microphone, camera and screen without a click, since this is driven by voice.
 */
export function configureSession(session: Session): void {
  // Google sign-in refuses user agents that name Electron or the app ("Voice Browser/0.1.0" slipped past the old pattern).
  session.setUserAgent(CHROME_USER_AGENT);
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
