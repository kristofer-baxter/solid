import type { ChaosFinding, Profile, ProfileConfig } from "./types.js";

/** Global property where the in-page chaos bridge is installed. */
export const CHAOS_BRIDGE_GLOBAL = "__SOLID_CHAOS__";

/** Global hook invoked by the optional Vite `await`-point transform. */
export const CHAOS_AT_GLOBAL = "__SOLID_CHAOS_AT__";

/** Vite custom-event names carrying chaos control requests into the page and back. */
export const CHAOS_REQUEST_EVENT = "solid:chaos:request";
export const CHAOS_RESPONSE_EVENT = "solid:chaos:response";

/** Dev-server HTTP endpoint fronting chaos control/status inspection. */
export const CHAOS_ENDPOINT = "/__solid/chaos";

export interface ChaosBridgeBeginOptions {
  seed?: number;
  replay?: string;
  profile?: Profile | Partial<ProfileConfig>;
  baseTime?: number;
  overlay?: boolean;
}

export interface ChaosBridgeStatus {
  active: boolean;
  profile: Profile | "custom" | null;
  seed: number;
  replay: string;
  steps: number;
  pendingCount: number;
  leakCount: number;
  findingCount: number;
  pendingLabels: string[];
}

export interface ChaosBridgePayload {
  ok: boolean;
  profile: Profile | "custom";
  seed: number;
  replay: string;
  steps: number;
  findings: ChaosFinding[];
  summary: string;
}

export interface ChaosMethods {
  begin: { params: ChaosBridgeBeginOptions; result: ChaosBridgeStatus };
  step: { params: undefined; result: { released: string | null; status: ChaosBridgeStatus } };
  settle: { params: undefined; result: ChaosBridgeStatus };
  status: { params: undefined; result: ChaosBridgeStatus };
  end: { params: undefined; result: ChaosBridgePayload };
}

export type ChaosMethod = keyof ChaosMethods;

export interface ChaosRequest<M extends ChaosMethod = ChaosMethod> {
  id: number;
  method: M;
  params?: ChaosMethods[M]["params"];
}

export type ChaosResponse<M extends ChaosMethod = ChaosMethod> =
  | { id: number; result: ChaosMethods[M]["result"]; error?: undefined }
  | { id: number; error: string; result?: undefined };
