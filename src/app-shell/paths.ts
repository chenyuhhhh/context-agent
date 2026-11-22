import { homedir, platform } from "node:os";
import { join } from "node:path";

export interface ProductPaths {
  configDir: string;
  configFile: string;
  guidanceDir: string;
  dataDir: string;
  authFile: string;
  sessionsDir: string;
  databaseFile: string;
  trustFile: string;
  logsDir: string;
  leasesDir: string;
  memoryDir: string;
  cacheDir: string;
  worktreesDir: string;
  modelsFile: string;
  modelsStoreFile: string;
}

export interface PathEnvironment {
  HOME?: string;
  XDG_CONFIG_HOME?: string;
  XDG_DATA_HOME?: string;
  XDG_CACHE_HOME?: string;
  APPDATA?: string;
  LOCALAPPDATA?: string;
}

export function resolveProductPaths(
  env: PathEnvironment = process.env,
  os = platform(),
): ProductPaths {
  const home = env.HOME ?? homedir();
  let configBase: string;
  let dataBase: string;
  let cacheBase: string;

  if (os === "win32") {
    configBase = env.APPDATA ?? join(home, "AppData", "Roaming");
    dataBase = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    cacheBase = join(env.LOCALAPPDATA ?? dataBase, "Cache");
  } else if (os === "darwin") {
    configBase = join(home, "Library", "Application Support");
    dataBase = configBase;
    cacheBase = join(home, "Library", "Caches");
  } else {
    configBase = env.XDG_CONFIG_HOME ?? join(home, ".config");
    dataBase = env.XDG_DATA_HOME ?? join(home, ".local", "share");
    cacheBase = env.XDG_CACHE_HOME ?? join(home, ".cache");
  }

  const configDir = join(configBase, "context-agent");
  const dataDir = join(dataBase, "context-agent");
  const cacheDir = join(cacheBase, "context-agent");
  return {
    configDir,
    configFile: join(configDir, "config.json"),
    guidanceDir: join(configDir, "guidance"),
    dataDir,
    authFile: join(dataDir, "auth.json"),
    sessionsDir: join(dataDir, "sessions"),
    databaseFile: join(dataDir, "context-agent.db"),
    trustFile: join(dataDir, "trust.json"),
    logsDir: join(dataDir, "logs"),
    leasesDir: join(dataDir, "leases"),
    memoryDir: join(dataDir, "memory"),
    cacheDir,
    worktreesDir: join(cacheDir, "worktrees"),
    modelsFile: join(configDir, "models.json"),
    modelsStoreFile: join(dataDir, "models-store.json"),
  };
}
