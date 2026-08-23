import { describe, expect, it } from "vitest";
import { resolveProductPaths } from "../src/app-shell/paths.js";

describe("resolveProductPaths", () => {
  it("uses XDG locations on Linux", () => {
    const paths = resolveProductPaths(
      {
        HOME: "/home/test",
        XDG_CONFIG_HOME: "/cfg",
        XDG_DATA_HOME: "/data",
        XDG_CACHE_HOME: "/cache",
      },
      "linux",
    );
    expect(paths.configFile).toBe("/cfg/context-agent/config.json");
    expect(paths.authFile).toBe("/data/context-agent/auth.json");
    expect(paths.sessionsDir).toBe("/data/context-agent/sessions");
    expect(paths.cacheDir).toBe("/cache/context-agent");
  });

  it("keeps Windows configuration and data separate", () => {
    const paths = resolveProductPaths(
      { HOME: "C:\\Users\\test", APPDATA: "C:\\Roaming", LOCALAPPDATA: "C:\\Local" },
      "win32",
    );
    expect(paths.configDir).toContain("Roaming");
    expect(paths.dataDir).toContain("Local");
  });
});
