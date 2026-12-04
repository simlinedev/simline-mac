declare const __SIMLINE_MAC_VERSION__: string | undefined

/** Injected by the bundler from package.json; "0.0.0-dev" when run from source. */
export const APP_VERSION: string = typeof __SIMLINE_MAC_VERSION__ === "string" ? __SIMLINE_MAC_VERSION__ : "0.0.0-dev"

/** `hello.appVersionCode`: major * 10000 + minor * 100 + patch (at least 1). */
export const versionCode = (version: string): number => {
  const [major = 0, minor = 0, patch = 0] = version
    .split("-")[0]
    ?.split(".")
    .map((n) => Number.parseInt(n, 10) || 0) ?? []
  return Math.max(1, major * 10_000 + minor * 100 + patch)
}

export const APP_VERSION_CODE = versionCode(APP_VERSION)
