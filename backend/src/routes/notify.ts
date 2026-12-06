import express from "express";
import { requireCapability } from "../auth/middleware";
import type { NotifyService } from "../notify/service";
import type { DashboardStore } from "../store";
import type { AuditService } from "../audit/service";
import { parseNotifyConfig } from "../configRegistry";
import { notifyLogQuerySchema } from "../validation";
import {
  expectedConfigVersion,
  markTruncation,
  parseOrRespond,
  respondValidationError,
  sendConfigVersion,
} from "./helpers";
import { MAX_NOTIFY_PER_QUERY } from "../persistence";

/**
 * Notification records and effective-channel views require notify:read; they identify channels
 * and configuration readiness without returning endpoint secrets. Raw configuration and whole-file
 * writes require notify:write, validate before writing, and use ETag/If-Match merge protection.
 * Only urlEnv names are persisted; credential-bearing values stay in the environment.
 * This is deployment configuration, not vehicle command dispatch.
 */
export const buildNotifyRouter = (
  notify: NotifyService,
  store: DashboardStore,
  audit: AuditService,
): express.Router => {
  const router = express.Router();

  router.get("/notify/log", requireCapability("notify:read"), async (request, response) => {
    const parsed = notifyLogQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      respondValidationError(response, parsed.error);
      return;
    }
    const items = await notify.queryLog(parsed.data);
    response.json({ items, ...markTruncation(response, items.length, MAX_NOTIFY_PER_QUERY) });
  });

  router.get("/notify/config", requireCapability("notify:read"), (_request, response) => {
    response.json({ channels: notify.effectiveConfig() });
  });

  // The raw editable config for the write editor (`notify:write`): channels with their `urlEnv`
  // variable *names* (not secrets) + routing + groups, so the editor can round-trip the fields it
  // does not expose. Gated tighter than the redacted read view above.
  router.get("/notify/config/raw", requireCapability("notify:write"), (_request, response) => {
    sendConfigVersion(response, store.getConfigVersion("notify"));
    response.json({ config: store.getNotifyConfig() });
  });

  // Validate-first whole-file write (like the codebook / vehicles routes): parse in the route so an
  // invalid body is a 400 that never touches disk, then persist + reload via the store.
  router.put("/notify/config", requireCapability("notify:write"), async (request, response) => {
    const parsed = parseOrRespond(response, "invalid_notify", () =>
      parseNotifyConfig(request.body),
    );
    if (parsed === undefined) return;
    const config = await store.writeNotifyConfig(parsed, expectedConfigVersion(request));
    void audit.record({
      actor: request.user!.username,
      action: "notify_write",
      requestId: request.requestId,
      detail: { channelCount: config.channels.length },
    });
    sendConfigVersion(response, store.getConfigVersion("notify"));
    response.json({ config });
  });

  return router;
};
