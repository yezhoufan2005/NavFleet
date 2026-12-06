import { fleetApi, ApiError } from "@/lib/fleet";
import { useFleetStore } from "@/stores/fleet";
import { useAuth } from "@/composables/useAuth";
import { notify } from "@/composables/useNotifications";
import {
  ALERT_DISPOSITION_LABELS,
  canClaim as claimGuard,
  canRelease as releaseGuard,
  canIgnore as ignoreGuard,
  canUnignore as unignoreGuard,
  type DispositionState,
  type AlertDisposition,
  type AlertDispositionPayload,
} from "@navfleet/shared";

/**
 * Message disposition actions (认领 / 释放 / 忽略 / 取消忽略) — the operator's handling of a
 * message, server-backed and orthogonal to the signal lifecycle. The *state* is read from the
 * fleet store's disposition overlay (seeded from the backend, kept live by `alert.disposition`
 * WS events); this layer is the thin action surface over the four `POST /api/alerts/*` routes.
 *
 * Writes are optimistic: the overlay updates immediately, the authoritative payload the route
 * returns (and the WS broadcast that follows) confirms it, and a failure rolls back. A 409 is a
 * concurrency conflict — another operator moved first — so the overlay is reconciled to the
 * backend's `current` holder and the operator is told who now has it, rather than a bare retry.
 *
 * Every action requires effective `alerts:ack` and a non-kiosk session, regardless of base
 * role. Shared guards also enforce signal state and ownership: the claimant or an admin
 * may release or ignore an investigation; the ignorer or an admin may cancel an ignore.
 * The backend independently enforces these checks.
 */
export interface AlertRef {
  deviceId: string;
  id: string;
}

/** A disposition snapshot as the overlay stores it. */
interface DispositionSnapshot {
  firstSeenAt?: string;
  ignoreReason?: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  ignoredBy: string | null;
  ignoredAt: string | null;
  version: number;
}

interface DispositionReceipt extends AlertRef {
  confirmed: DispositionSnapshot | null;
}

export const useAlertDisposition = () => {
  const fleet = useFleetStore();
  const auth = useAuth();

  const key = (deviceId: string, id: string): string => `${deviceId}:${id}`;
  const dispositionOf = (deviceId: string, id: string): AlertDisposition =>
    fleet.getDisposition(deviceId, id);

  /** Ignoring supersedes the claim visually, without deleting its audit fields. */
  const handledBy = (deviceId: string, id: string): string | null => {
    const entry = fleet.getDispositionEntry(deviceId, id);
    return entry?.ignoredBy ?? entry?.claimedBy ?? null;
  };

  const canWrite = (): boolean =>
    Boolean(auth.state.user?.username && !auth.state.user.kiosk && auth.can("alerts:ack"));
  const authorizedState = (
    deviceId: string,
    id: string,
    includePending = false,
  ): DispositionState | null => {
    if (
      !canWrite() ||
      (!includePending && (!fleet.dispositionsReady || fleet.isDispositionPending(deviceId, id)))
    )
      return null;
    const active = fleet.state.devicesById[deviceId]?.alerts.some(
      (alert) => alert.id === id && alert.active !== false,
    );
    const entry = fleet.getConfirmedDisposition(deviceId, id);
    return active && entry ? { ...entry, active: true } : null;
  };
  const allows = (
    deviceId: string,
    id: string,
    guard: (state: DispositionState, actor: string, isAdmin: boolean) => string | null,
    includePending = false,
  ): boolean => {
    const state = authorizedState(deviceId, id, includePending);
    return Boolean(
      state && guard(state, auth.state.user!.username, auth.state.user!.role === "admin") === null,
    );
  };
  const canClaim = (deviceId: string, id: string) => allows(deviceId, id, claimGuard);
  const canRelease = (deviceId: string, id: string) => allows(deviceId, id, releaseGuard);
  const canIgnore = (deviceId: string, id: string) => allows(deviceId, id, ignoreGuard);
  const canIgnoreConfirmed = (deviceId: string, id: string) =>
    allows(deviceId, id, ignoreGuard, true);
  const canUnignore = (deviceId: string, id: string) => allows(deviceId, id, unignoreGuard);

  const snapshotOf = (deviceId: string, id: string): DispositionSnapshot | null => {
    const entry = fleet.getConfirmedDisposition(deviceId, id);
    return entry
      ? {
          firstSeenAt: entry.firstSeenAt,
          ignoreReason: entry.ignoreReason,
          claimedBy: entry.claimedBy,
          claimedAt: entry.claimedAt,
          ignoredBy: entry.ignoredBy,
          ignoredAt: entry.ignoredAt,
          version: entry.version,
        }
      : null;
  };

  const empty = (): DispositionSnapshot => ({
    claimedBy: null,
    claimedAt: null,
    ignoredBy: null,
    ignoredAt: null,
    version: 0,
  });

  const applyPayload = (deviceId: string, id: string, payload: AlertDispositionPayload): void => {
    fleet.applyDisposition(key(deviceId, id), {
      firstSeenAt: payload.firstSeenAt,
      ignoreReason: payload.ignoreReason,
      claimedBy: payload.claimedBy,
      claimedAt: payload.claimedAt,
      ignoredBy: payload.ignoredBy,
      ignoredAt: payload.ignoredAt,
      version: payload.version,
    });
  };

  /** Map a write failure to a toast; a 409 reconciles the overlay to the backend's holder. */
  const reportFailure = (deviceId: string, id: string, error: unknown, fallback: string): void => {
    const current =
      error instanceof ApiError
        ? ((error.data as { current?: AlertDispositionPayload } | null)?.current ?? null)
        : null;
    if (current) applyPayload(deviceId, id, current);
    if (error instanceof ApiError && error.status === 409) {
      const latest = fleet.getConfirmedDisposition(deviceId, id) ?? current;
      const who = latest?.ignoredBy ?? latest?.claimedBy;
      const verb = latest?.ignoredBy ? "忽略" : "认领";
      notify(who ? `操作冲突：该消息已被 ${who} ${verb}` : "消息状态已变化，请确认后重试", {
        type: "warning",
        dedupeKey: "alert-disposition-conflict",
      });
      return;
    }
    const code = error instanceof Error ? error.message : "";
    const denied = error instanceof ApiError && error.status === 403;
    notify(denied || code === "forbidden" ? "没有处理该消息的权限" : fallback, {
      type: "error",
      dedupeKey: "alert-disposition-failed",
    });
  };

  const run = async (
    deviceId: string,
    id: string,
    optimistic: DispositionSnapshot,
    write: (
      version: number | undefined,
      firstSeenAt: string | undefined,
    ) => Promise<AlertDispositionPayload>,
    fallback: string,
  ): Promise<AlertDispositionPayload | null> => {
    if (!deviceId || !id) return null;
    const eventKey = key(deviceId, id);
    const token = fleet.beginDisposition(eventKey, optimistic);
    if (token === null) return null;
    try {
      const payload = await write(optimistic.version, optimistic.firstSeenAt);
      if (!fleet.finishDisposition(eventKey, token)) return null;
      applyPayload(deviceId, id, payload);
      return payload;
    } catch (error) {
      if (fleet.finishDisposition(eventKey, token)) reportFailure(deviceId, id, error, fallback);
      return null;
    }
  };

  const claim = (deviceId: string, id: string) => {
    if (!canClaim(deviceId, id)) return Promise.resolve(null);
    const prev = snapshotOf(deviceId, id);
    return run(
      deviceId,
      id,
      {
        ...empty(),
        ...prev,
        claimedBy: auth.state.user?.username ?? "",
        claimedAt: new Date().toISOString(),
      },
      (version, firstSeenAt) => fleetApi.claimAlert(deviceId, id, version, firstSeenAt),
      "认领失败，请稍后重试",
    );
  };

  const release = (deviceId: string, id: string) => {
    if (!canRelease(deviceId, id)) return Promise.resolve(null);
    const prev = snapshotOf(deviceId, id);
    return run(
      deviceId,
      id,
      { ...empty(), ...prev, claimedBy: null, claimedAt: null },
      (version, firstSeenAt) => fleetApi.releaseAlert(deviceId, id, version, firstSeenAt),
      "释放失败，请稍后重试",
    );
  };

  const receiptOf = (
    deviceId: string,
    id: string,
    payload: AlertDispositionPayload | null,
  ): DispositionReceipt | null => {
    if (!payload) return null;
    const confirmed = fleet.getConfirmedDisposition(deviceId, id);
    return confirmed?.version === payload.version ? { deviceId, id, confirmed } : null;
  };

  const ignore = async (
    deviceId: string,
    id: string,
    reason?: string,
  ): Promise<DispositionReceipt | null> => {
    if (!canIgnore(deviceId, id)) return null;
    const prev = snapshotOf(deviceId, id);
    const payload = await run(
      deviceId,
      id,
      {
        ...empty(),
        ...prev,
        ignoredBy: auth.state.user?.username ?? "",
        ignoredAt: new Date().toISOString(),
      },
      (version, firstSeenAt) => fleetApi.ignoreAlert(deviceId, id, reason, version, firstSeenAt),
      "忽略失败，请稍后重试",
    );
    return receiptOf(deviceId, id, payload);
  };

  const unignore = (deviceId: string, id: string) => {
    if (!canUnignore(deviceId, id)) return Promise.resolve(null);
    const prev = snapshotOf(deviceId, id);
    return run(
      deviceId,
      id,
      { ...empty(), ...prev, ignoredBy: null, ignoredAt: null },
      (version, firstSeenAt) => fleetApi.unignoreAlert(deviceId, id, version, firstSeenAt),
      "取消忽略失败，请稍后重试",
    );
  };

  const ignoreMany = async (refs: readonly AlertRef[]): Promise<DispositionReceipt[]> => {
    const results = await Promise.all(refs.map(({ deviceId, id }) => ignore(deviceId, id)));
    return results.filter((result): result is DispositionReceipt => result !== null);
  };

  const unignoreMany = async (refs: readonly AlertRef[]): Promise<DispositionReceipt[]> => {
    const results = await Promise.all(
      refs.map(async ({ deviceId, id }) => receiptOf(deviceId, id, await unignore(deviceId, id))),
    );
    return results.filter((result): result is DispositionReceipt => result !== null);
  };

  /** Undo only receipts whose confirmed snapshot is unchanged and inverse action still allowed. */
  const undoDisposition = async (
    receipts: readonly DispositionReceipt[],
    action: "ignore" | "unignore",
  ): Promise<void> => {
    const current = receipts.filter(
      ({ deviceId, id, confirmed }) =>
        confirmed &&
        confirmed === fleet.getConfirmedDisposition(deviceId, id) &&
        (action === "unignore" ? canUnignore(deviceId, id) : canIgnore(deviceId, id)),
    );
    if (current.length !== receipts.length) {
      notify("部分消息状态已变化，无法撤销对应操作", { type: "warning" });
    }
    await (action === "unignore" ? unignoreMany : ignoreMany)(current);
  };

  return {
    dispositionOf,
    handledBy,
    canWrite,
    canClaim,
    canRelease,
    canIgnore,
    canIgnoreConfirmed,
    canUnignore,
    dispositionLabel: (d: AlertDisposition): string => ALERT_DISPOSITION_LABELS[d],
    claim,
    release,
    ignore,
    unignore,
    ignoreMany,
    unignoreMany,
    undoDisposition,
  };
};
