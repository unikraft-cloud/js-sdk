// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

import { Api } from "./api/index.js";
import { readEnv } from "./core/env.js";
import { type ApiClientConfig, preconnect } from "./core/http.js";
import {
  CONTROLPLANE_BASE_URL,
  DEFAULT_METRO,
  type Metro,
  type MetroEndpoint,
  type MetroScope,
  metroBaseUrl,
} from "./core/metro.js";
import { Session } from "./core/session.js";
import { Certificates } from "./resources/certificates.js";
import { Instances } from "./resources/instances.js";
import { Sandboxes } from "./resources/sandboxes/index.js";
import { ServiceGroups } from "./resources/service-groups.js";
import { Users } from "./resources/users.js";
import { Volumes } from "./resources/volumes.js";

/** Default User-Agent sent with every request. */
const USER_AGENT = "@unikraft/cloud";

/** Configuration for the top-level {@link UnikraftCloud} client. */
export interface UnikraftCloudConfig
  extends Pick<
    ApiClientConfig,
    | "fetch"
    | "proxyFromEnv"
    | "dnsCache"
    | "http2"
    | "maxConnections"
    | "http2Direct"
    | "maxCreatesPerMs"
    | "http2Worker"
  > {
  /**
   * Bearer token used for authentication. Falls back to the `UKC_TOKEN`
   * environment variables when omitted.
   */
  token?: string;
  /**
   * Pin the client to a single metro, e.g. `"fra"`, or to a full `http(s)://`
   * base URL for a staging or self-hosted deployment (used verbatim). Falls back
   * to the `UKC_METRO` environment variable. When omitted, operations cover
   * **every** metro the account can reach.
   */
  metro?: Metro;
  /**
   * The metros operations cover by default: `"all"` (the default), one metro, or
   * a list. Takes precedence over {@link UnikraftCloudConfig.metro}, which only
   * remains the target for operations that must pick a single metro.
   */
  metros?: MetroScope;
  /** Explicit platform API base URL; overrides {@link UnikraftCloudConfig.metro}. */
  baseUrl?: string;
  /** Override the control-plane API base URL. */
  controlPlaneUrl?: string;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Override the default User-Agent. */
  userAgent?: string;
  /**
   * Prepare the connection to the API host of a metro when the client for it
   * is made, not at its first request: when this constructor names one metro
   * (`metro`, `baseUrl` or `UKC_METRO`), and in {@link UnikraftCloud.metro}.
   * With `http2Direct` on Node, the SDK opens the HTTP/2 session, with its TLS
   * handshake. Otherwise it only starts the DNS lookup of the host. This
   * never throws: if the connection fails, the first request opens a new one.
   * An open connection does not keep the process alive. A TCP connect with no
   * answer does, so the SDK gives up an early connection that is not up after
   * 1 s and that no request uses yet. A DNS lookup that has not answered also
   * keeps the process alive. Defaults to `false`.
   */
  preconnect?: boolean;
}

/**
 * The idiomatic resource clients for one metro scope. Every operation on these
 * covers the scope: reads fan out and are merged, and each result carries the
 * `metro` it came from.
 */
export class Scope {
  /** Instances (microVMs). */
  readonly instances: Instances;
  /** Persistent volumes. */
  readonly volumes: Volumes;
  /** Service groups (load-balanced networking). */
  readonly services: ServiceGroups;
  /** TLS certificates. */
  readonly certificates: Certificates;
  /** Users and quotas. */
  readonly users: Users;
  /** Which metros these clients cover. */
  readonly scope: MetroScope;
  /**
   * The transport and metro knowledge these clients share: one set of
   * credentials, one metro discovery. Pass it on rather than rebuilding it —
   * `Sandbox.create({ client })` borrows exactly this.
   */
  readonly session: Session;

  constructor(session: Session, scope: MetroScope) {
    this.session = session;
    this.scope = scope;
    this.instances = new Instances(session, scope);
    this.volumes = new Volumes(session, scope);
    this.services = new ServiceGroups(session, scope);
    this.certificates = new Certificates(session, scope);
    this.users = new Users(session, scope);
  }
}

/**
 * The resource clients for exactly one metro, as returned by
 * {@link UnikraftCloud.metro}. Because the metro is known, single-resource
 * operations need no lookup: `get(ref).suspend()` is one request.
 */
export class MetroClient extends Scope {
  /** The metro these clients are pinned to. */
  readonly endpoint: MetroEndpoint;
  /** The raw API surfaces, with the platform API pinned to this metro. */
  readonly api: Api;
  /**
   * Sandboxes (instances carrying the sandbox plugin). Here rather than on
   * {@link Scope}, because a sandbox lives in exactly one metro.
   */
  readonly sandboxes: Sandboxes;

  constructor(session: Session, endpoint: MetroEndpoint) {
    super(session, endpoint.metro);
    this.endpoint = endpoint;
    this.api = new Api({ ...session.platform, baseUrl: endpoint.baseUrl }, session.controlPlane);
    this.sandboxes = new Sandboxes(session, endpoint.metro);
    if (session.preconnect) preconnect({ ...session.platform, baseUrl: endpoint.baseUrl });
  }
}

/** Build the shared session (transport + metro discovery) from user config. */
function buildSession(config: UnikraftCloudConfig): Session {
  const envMetro = readEnv("UKC_METRO");
  const metro = config.metro ?? envMetro;
  const token = config.token ?? readEnv("UKC_TOKEN");
  const shared = {
    token,
    fetch: config.fetch,
    headers: config.headers,
    userAgent: config.userAgent ?? USER_AGENT,
    proxyFromEnv: config.proxyFromEnv,
    dnsCache: config.dnsCache,
    http2: config.http2,
    maxConnections: config.maxConnections,
    http2Direct: config.http2Direct,
    maxCreatesPerMs: config.maxCreatesPerMs,
    http2Worker: config.http2Worker,
  };

  // A named base URL (explicitly, or as the `metro`) is the only endpoint there
  // is: there is nothing to discover, and no hostnames to invent.
  const explicitUrl =
    config.baseUrl ?? (metro !== undefined && /^https?:\/\//i.test(metro) ? metro : undefined);
  const defaultMetro = metro ?? DEFAULT_METRO;
  const baseUrl = explicitUrl ? metroBaseUrl(explicitUrl) : metroBaseUrl(defaultMetro);

  const platform: ApiClientConfig = { ...shared, baseUrl };
  const controlPlane: ApiClientConfig = {
    ...shared,
    baseUrl: config.controlPlaneUrl ?? CONTROLPLANE_BASE_URL,
  };

  return new Session({
    platform,
    controlPlane,
    defaultMetro,
    pinned: explicitUrl ? { metro: baseUrl, baseUrl } : undefined,
    preconnect: config.preconnect,
  });
}

/** Work out the default scope: an explicit list, a pinned metro, or every metro. */
function defaultScope(config: UnikraftCloudConfig): MetroScope {
  if (config.metros !== undefined) return config.metros;
  const metro = config.metro ?? readEnv("UKC_METRO");
  return metro ?? "all";
}

/**
 * The Unikraft Cloud SDK entry point.
 *
 * By default the client is account-wide: reads cover every metro the account can
 * reach and are merged into one stream, with each result tagged by metro. Narrow
 * that whenever you already know where a resource lives — with
 * {@link UnikraftCloud.metro}, `{ metros }` on a call, or `metro`/`metros` in the
 * constructor — which also skips metro discovery.
 *
 * The raw, spec-shaped API stays available on {@link UnikraftCloud.api} and from
 * `@unikraft/cloud/api/platform` and `@unikraft/cloud/api/controlplane`.
 *
 * @example
 * ```ts
 * import { UnikraftCloud } from "@unikraft/cloud";
 *
 * const ukc = new UnikraftCloud({ token: process.env.UKC_TOKEN });
 *
 * // Every metro, merged as the pages arrive.
 * for await (const inst of ukc.instances.list({ details: true })) {
 *   console.log(inst.metro, inst.name, inst.state);
 * }
 *
 * // One metro, one request per operation.
 * await ukc.metro("fra").instances.get({ name: "web" }).suspend();
 * ```
 */
export class UnikraftCloud extends Scope {
  /**
   * The raw ("plumbing") API surfaces: `api.platform` (metro-scoped, pointing at
   * the default metro unless a call passes `baseUrl`) and `api.controlplane`.
   */
  readonly api: Api;

  #metros = new Map<string, MetroClient>();

  constructor(config: UnikraftCloudConfig = {}) {
    const session = buildSession(config);
    super(session, defaultScope(config));
    this.api = new Api(session.platform, session.controlPlane);
    // With no metro named, the first request goes to the control plane to
    // discover the metros, so the client knows of no API host that it uses.
    const named = config.baseUrl ?? config.metro ?? readEnv("UKC_METRO");
    if (session.preconnect && named !== undefined) preconnect(session.platform);
  }

  /**
   * The resource clients for a single metro. Cached, so repeated calls share one
   * set of clients.
   *
   * @example
   * const fra = ukc.metro("fra");
   * await fra.instances.create({ image: "nginx:latest" });
   */
  metro(metro: Metro): MetroClient {
    const endpoint = this.session.endpointFor(metro);
    const cached = this.#metros.get(endpoint.baseUrl);
    if (cached) return cached;
    const client = new MetroClient(this.session, endpoint);
    this.#metros.set(endpoint.baseUrl, client);
    return client;
  }

  /**
   * The resource clients for several metros, or for every metro (`"all"`).
   *
   * @example
   * for await (const inst of ukc.metros(["fra", "dal"]).instances.list()) { ... }
   */
  metros(scope: MetroScope): Scope {
    return new Scope(this.session, scope);
  }

  /**
   * Every metro this account can reach, as reported by the control plane and
   * cached for the client's lifetime.
   *
   * @example
   * for (const { metro, baseUrl } of await ukc.availableMetros()) {
   *   console.log(metro, baseUrl);
   * }
   */
  availableMetros(): Promise<MetroEndpoint[]> {
    return this.session.discover();
  }
}

export default UnikraftCloud;

export type * as controlplane from "./api/controlplane/models.gen.js";
// Raw ("plumbing") API layer.
export { Api, ControlPlaneApi, PlatformApi } from "./api/index.js";
// Wire types, namespaced per API surface.
export type * as platform from "./api/platform/models.gen.js";

// Multi-metro fan-out.
export {
  AmbiguousRefError,
  fanout,
  fanoutSettled,
  type MetroFailure,
  MetroFanoutError,
  type MetroOutcome,
} from "./core/fanout.js";
export {
  type HandleSteps,
  type Located,
  type MetroTarget,
  ResourceHandle,
} from "./core/handle.js";
// Chainable resource handles.
export { HandleSet } from "./core/handle-set.js";
// Error type and transport primitives.
export {
  ApiClient,
  type ApiClientConfig,
  type ApiResponse,
  type CallOptions,
  type FetchLike,
  type ResponseError,
  UnikraftCloudError,
  type UnikraftCloudErrorKind,
} from "./core/http.js";
// Metros and scopes.
export {
  CONTROLPLANE_BASE_URL,
  DEFAULT_METRO,
  KNOWN_METROS,
  type Metro,
  type MetroEndpoint,
  type MetroScope,
  metroBaseUrl,
  metroEndpoint,
  type WithMetro,
  withMetro,
} from "./core/metro.js";
// Pagination + response helpers.
export { collect, paginate } from "./core/pagination.js";
// Updating resources: patch objects and the staged editor.
export {
  type DeletePatch,
  type Patch,
  type PatchItem,
  type PatchOp,
  ResourceEditor,
  toPatchItems,
} from "./core/patch.js";

export { pluginBaseUrl } from "./core/plugin.js";
// Resource plumbing shared by the idiomatic clients.
export { type MetroGroup, Resource, type ScopeOptions } from "./core/resource.js";

export {
  describeRef,
  type Envelope,
  orAbsent,
  type Ref,
  toQuery,
  toRefs,
  unwrap,
  unwrapFirst,
  unwrapList,
  type WireRef,
  wireRef,
} from "./core/response.js";
export { Session, type SessionConfig } from "./core/session.js";
export {
  type Certificate,
  CertificateHandle,
  type CertificateRef,
  CertificateSet,
  Certificates,
  type CertificateUpdate,
  type ListCertificatesOptions,
} from "./resources/certificates.js";
// Idiomatic resource clients (also reachable via the `UnikraftCloud` instance).
export {
  type CreateInstanceInput,
  type Instance,
  type InstanceEditor,
  InstanceHandle,
  type InstanceMembers,
  type InstancePatch,
  type InstanceProperties,
  type InstanceRef,
  InstanceSet,
  Instances,
  type InstanceUpdate,
  type ListInstancesOptions,
  type LogsOptions,
  type UpdatedInstance,
  type WaitOptions,
} from "./resources/instances.js";
// The sandbox surface: the porcelain client plus the options it accepts.
export {
  Command,
  type CommandLogs,
  type ConnectSandboxOptions,
  type CreateSandboxOptions,
  DEFAULT_AUTOKILL_MS,
  DEFAULT_BOOT_TIMEOUT_S,
  DEFAULT_PLUGIN_IMAGE,
  DEFAULT_PLUGIN_NAME,
  DEFAULT_PLUGIN_ROM,
  type ExecOptions,
  type ExecResult,
  type GetSandboxOptions,
  type ListSandboxesOptions,
  type LogsRawOptions,
  type ParentsOptions,
  type ReleaseLogsOptions,
  Sandbox,
  type SandboxCallOptions,
  Sandboxes,
  type SandboxRef,
  type SandboxRequestOptions,
  type SandboxSpec,
  type StartCommandOptions,
  type StdinOptions,
  type WaitCommandOptions,
  type WriteFileOptions,
} from "./resources/sandboxes/index.js";
export {
  type ListServiceGroupsOptions,
  type ServiceGroup,
  type ServiceGroupEditor,
  ServiceGroupHandle,
  type ServiceGroupMembers,
  type ServiceGroupPatch,
  type ServiceGroupProperties,
  type ServiceGroupRef,
  ServiceGroupSet,
  ServiceGroups,
  type ServiceGroupUpdate,
  type UpdatedServiceGroup,
} from "./resources/service-groups.js";
export { type Quota, Users } from "./resources/users.js";
export {
  type ListVolumesOptions,
  type UpdatedVolume,
  type Volume,
  type VolumeAttach,
  type VolumeDetach,
  type VolumeEditor,
  VolumeHandle,
  type VolumeMembers,
  type VolumePatch,
  type VolumeProperties,
  type VolumeRef,
  VolumeSet,
  Volumes,
  type VolumeUpdate,
} from "./resources/volumes.js";
