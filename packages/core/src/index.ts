export const VERSION = "0.0.1";

export { classifyWindows, filtersSchemaVersion } from "./filters.ts";
export type { Verdict, WindowsItem } from "./filters.ts";

export { formatError, loadManifest, MAX_EXTENDS_DEPTH, parseManifest, SCHEMA_VERSION } from "./manifest.ts";
export type { Manifest, ManifestError, ManifestReader, PackageSpec, ParseResult, ResolvedManifest } from "./manifest.ts";

export { classifyHttpError, createRealSys, detectPlatform, parseRegQueryOutput } from "./sys.ts";
export type { ExecOptions, ExecResult, HttpErrorKind, HttpOptions, HttpResponse, Platform, RegistryValue, Sys } from "./sys.ts";

export { createFakeSys } from "./fake-sys.ts";
export type { CommandHandler, ExecCall, FakeSys, FakeSysOptions, HttpCall, HttpHandler } from "./fake-sys.ts";
