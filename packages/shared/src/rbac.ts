import type { UserRole } from "./index";

/**
 * Fine-grained capabilities: one controlled action per item, shared by backend gates,
 * built-in role presets and the console's `can()` checks. Ordinary monitoring reads are
 * available to every authenticated user; writes, administration and sensitive reads
 * require capabilities. The admin preset references the full catalog so new capabilities
 * cannot accidentally lock administrators out.
 */
export const CAPABILITIES = [
  "alerts:ack", // Claim, release, ignore and cancel an ignore.
  "vehicles:write", // Read and write device onboarding configuration.
  "formations:write", // Read and write formation configuration.
  "scenes:write", // Write scene configuration and upload scene resources.
  "codebook:write", // Replace the deployment codebook.
  "notify:read", // Read outbound send records and effective channels.
  "notify:write", // Write outbound channel and routing configuration.
  "rules:write", // Write message-rule thresholds, switches and scopes.
  "reports:write", // Write scheduled-report configuration.
  "audit:read", // Query the audit log.
  "users:manage", // Manage users, passwords and sessions.
  "debug:ingest", // Debug injection, additionally gated by the backend's environment policy.
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/**
 * Built-in base-role presets: viewer has no capabilities, operator can handle messages,
 * and admin holds the whole catalog. Custom roles add grants through user groups;
 * a user's `role` remains one of these built-in values.
 */
export const ROLE_CAPABILITIES: Record<UserRole, readonly Capability[]> = {
  viewer: [],
  operator: ["alerts:ack"],
  admin: CAPABILITIES,
};

/** Unknown roles yield no grants; admin always receives the full catalog. */
export const capabilitiesForRole = (role: UserRole): readonly Capability[] =>
  ROLE_CAPABILITIES[role] ?? [];

/**
 * A named capability subset referenced by groups, not a value of the user's base `role`.
 * Keeping grants separate preserves the closed `UserRole` enum and its runtime validators.
 * Management is gated by `users:manage` and the caller's grant hierarchy.
 */
export interface RbacRole {
  id: string;
  name: string;
  capabilities: Capability[];
  createdAt: string;
  updatedAt: string;
}

/**
 * A group binds users to custom roles. Members receive their base preset unioned with
 * the capabilities of every custom role referenced by their groups.
 */
export interface RbacGroup {
  id: string;
  name: string;
  description: string;
  roleIds: string[];
  memberUsernames: string[];
  createdAt: string;
  updatedAt: string;
}

/** Writers must also pass the read gate used to load the outbound editor. */
const IMPLIED_CAPABILITIES: Partial<Record<Capability, readonly Capability[]>> = {
  "notify:write": ["notify:read"],
};

/**
 * Resolve base-role grants plus group grants, then add implied capabilities.
 * Kiosk accounts are created with the viewer preset and ignore all group grants:
 * adding a wall-display account to a group must not break its read-only boundary.
 * Catalog order gives deduplicated, deterministic responses and assertions.
 * The backend resolves from cached roles/groups per request; the console can reuse it for previews.
 */
export const resolveEffectiveCapabilities = (
  user: { username: string; role: UserRole; kiosk?: boolean },
  roles: readonly RbacRole[],
  groups: readonly RbacGroup[],
): Capability[] => {
  const caps = new Set<Capability>(capabilitiesForRole(user.role));
  if (!user.kiosk) {
    const roleById = new Map(roles.map((role) => [role.id, role]));
    for (const group of groups) {
      if (!group.memberUsernames.includes(user.username)) continue;
      for (const roleId of group.roleIds) {
        for (const capability of roleById.get(roleId)?.capabilities ?? []) {
          caps.add(capability);
        }
      }
    }
  }
  for (const capability of [...caps]) {
    for (const implied of IMPLIED_CAPABILITIES[capability] ?? []) caps.add(implied);
  }
  return CAPABILITIES.filter((capability) => caps.has(capability));
};

/** Base-role hierarchy for preventing a lower-ranked user from managing a higher-ranked one. */
export const ROLE_RANK: Record<UserRole, number> = {
  viewer: 0,
  operator: 1,
  admin: 2,
};

/** Both base rank and effective grants participate in user-management checks. */
export interface RankedUser {
  username: string;
  role: UserRole;
  capabilities: readonly Capability[];
}

const isSubset = (inner: readonly Capability[], outer: readonly Capability[]): boolean =>
  inner.every((capability) => outer.includes(capability));

/**
 * A group can grant `users:manage` to a non-admin, so capability alone must not permit
 * privilege escalation. Non-admins may manage only strictly lower base roles whose effective
 * grants are a subset of their own; that also excludes managing themselves.
 * Admins bypass this hierarchy, not the separate last-admin, self-action or protected-account guards.
 */
export const canManageUser = (actor: RankedUser, target: RankedUser): boolean => {
  if (actor.role === "admin") return true;
  return (
    ROLE_RANK[target.role] < ROLE_RANK[actor.role] &&
    isSubset(target.capabilities, actor.capabilities)
  );
};

/** Admins may assign any base role; other managers may assign only lower-ranked roles. */
export const canAssignRole = (actor: { role: UserRole }, role: UserRole): boolean =>
  actor.role === "admin" || ROLE_RANK[role] < ROLE_RANK[actor.role];

/** Non-admin managers may delegate only capabilities they already hold. */
export const canGrantCapabilities = (
  actor: { role: UserRole; capabilities: readonly Capability[] },
  capabilities: readonly Capability[],
): boolean => actor.role === "admin" || isSubset(capabilities, actor.capabilities);
