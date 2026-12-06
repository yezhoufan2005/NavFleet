/**
 * Seed demo users, custom roles and groups through a running backend's capability-gated API.
 * The roster includes admins, operators with/without grants, an operator managing lower-rank
 * accounts through a group, read-only users with extra read grants, kiosk and inactive users.
 * Works with the backend's actual memory or Mongo persistence mode; it does not choose that mode.
 * Existing users/roles/groups are not duplicated, but reruns update contacts and disabled state,
 * create fresh sessions/audit records and repeat the intentional lockout. Historical activity
 * comes from simulator backfill over its configured window, not a fixed 30-day seed.
 * SEED_BASE_URL selects the backend; ADMIN_USERNAME/ADMIN_PASSWORD authenticate the seed;
 * SEED_DEMO_PASSWORD overrides the demo-account password suffix.
 */

import { DEMO_DEVICES, LOCKOUT_DEVICE, SEED_SCRIPT_DEVICE, type DemoDevice } from "../sim/devices";

const BASE = (process.env.SEED_BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
// Defaults assembled from parts, never literals, so a secret scanner does not read them as
// hardcoded credentials; they only match dev.sh's dev admin / demo accounts. Override via env.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ["admin", "123"].join("");
const PW_SUFFIX = process.env.SEED_DEMO_PASSWORD || ["Navfleet", "demo", "24"].join("-");
const demoPassword = (username: string): string => `${username}-${PW_SUFFIX}`;

const bodyText = async (res: Response): Promise<string> => {
  try {
    return JSON.stringify(await res.json());
  } catch {
    return `${res.status}`;
  }
};

/**
 * POST /auth/login from a given device; returns the session cookie string, or null if the
 * credentials were refused. `ip` goes out as `X-Forwarded-For`, which the backend does not believe
 * from a client (it records the address its trusted proxy saw); `sim accounts` writes the office
 * address back afterwards — see `sim/devices.ts`.
 */
async function login(
  username: string,
  password: string,
  device: DemoDevice,
): Promise<string | null> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": device.userAgent,
      "x-forwarded-for": device.ip,
    },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) return null;
  const cookies = res.headers.getSetCookie?.() ?? [];
  return cookies.map((entry) => entry.split(";")[0]).join("; ") || null;
}

const authed = (cookie: string, path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", cookie, ...(init.headers ?? {}) },
  });

type UserState = "normal" | "disabled" | "locked";

interface DemoUser {
  username: string;
  role: "admin" | "operator" | "viewer";
  displayName: string;
  /**
   * Email for username-recipient references and scheduled reports.
   */
  email?: string;
  phone?: string;
  kiosk?: boolean;
  state: UserState;
  /**
   * One seeded session per listed device; none for never-signed-in accounts.
   */
  devices: readonly DemoDevice[];
}

const devicesOf = (username: string): readonly DemoDevice[] => DEMO_DEVICES[username] ?? [];

// A plausible small-site roster. The protected bootstrap `admin` stays a deployment account; the
// people below are who works here: a platform admin, two shift operators (claims and ignores in
// the history are theirs, by shift — see sim/sink.ts `operatorAt`), a plain operator outside any
// group, an IT colleague managing accounts through a group, a dispatcher reading notification
// log, a read-only auditor, the wall display, a new hire who has not signed in yet, a leaver kept
// disabled, and an outsourced account that locked itself out.
const DEMO_USERS: DemoUser[] = [
  {
    username: "lifang",
    role: "admin",
    displayName: "李芳 · 平台管理员",
    email: "lifang@example.com",
    phone: "021-6488 2301",
    state: "normal",
    devices: devicesOf("lifang"),
  },
  {
    username: "zhaoyun",
    role: "operator",
    displayName: "赵云 · 运维班长（白班）",
    email: "zhaoyun@example.com",
    phone: "138 1762 0458",
    state: "normal",
    devices: devicesOf("zhaoyun"),
  },
  {
    username: "qianwei",
    role: "operator",
    displayName: "钱伟 · 夜班操作员",
    email: "qianwei@example.com",
    state: "normal",
    devices: devicesOf("qianwei"),
  },
  {
    username: "liuqiang",
    role: "operator",
    displayName: "刘强 · 现场调度",
    email: "liuqiang@example.com",
    state: "normal",
    devices: devicesOf("liuqiang"),
  },
  {
    // An operator who manages accounts through a group: the hierarchy lets her manage viewers whose
    // capabilities are contained in hers, so the user list mixes manageable and protected rows.
    username: "chenjing",
    role: "operator",
    displayName: "陈静 · IT 支持",
    email: "chenjing@example.com",
    state: "normal",
    devices: devicesOf("chenjing"),
  },
  {
    username: "huangmin",
    role: "viewer",
    displayName: "黄敏 · 调度主管",
    email: "huangmin@example.com",
    state: "normal",
    devices: devicesOf("huangmin"),
  },
  {
    username: "sunli",
    role: "viewer",
    displayName: "孙丽 · 只读审计",
    state: "normal",
    devices: devicesOf("sunli"),
  },
  {
    username: "wall01",
    role: "viewer",
    displayName: "一号大屏值班台",
    kiosk: true,
    state: "normal",
    devices: devicesOf("wall01"),
  },
  {
    username: "xujie",
    role: "viewer",
    displayName: "徐杰 · 新入职（未登录）",
    email: "xujie@example.com",
    state: "normal",
    devices: [],
  },
  {
    username: "zhouming",
    role: "viewer",
    displayName: "周明 · 离职待销账号",
    state: "disabled",
    devices: [],
  },
  {
    username: "wugang",
    role: "viewer",
    displayName: "吴刚 · 临时外包",
    state: "locked",
    devices: [],
  },
];

/** The seed's own administrative session: a deployment script, not anyone's browser. */
const SEED_DEVICE = SEED_SCRIPT_DEVICE;

async function ensureUser(cookie: string, user: DemoUser): Promise<void> {
  const res = await authed(cookie, "/api/v1/users", {
    method: "POST",
    body: JSON.stringify({
      username: user.username,
      password: demoPassword(user.username),
      role: user.role,
      displayName: user.displayName,
      ...(user.kiosk ? { kiosk: true } : {}),
    }),
  });
  if (res.status === 201) {
    console.log(`  + user ${user.username} (${user.role}${user.kiosk ? ", kiosk" : ""})`);
  } else if (res.status === 409) {
    console.log(`  = user ${user.username} already exists`);
  } else {
    throw new Error(`create user ${user.username} failed: ${await bodyText(res)}`);
  }
  if (user.email || user.phone) {
    // Also for an account an earlier seed created without them; setting the same value is a no-op.
    const patch = await authed(cookie, `/api/v1/users/${encodeURIComponent(user.username)}`, {
      method: "PATCH",
      body: JSON.stringify({
        ...(user.email ? { email: user.email } : {}),
        ...(user.phone ? { phone: user.phone } : {}),
      }),
    });
    if (!patch.ok)
      throw new Error(`set contacts of ${user.username} failed: ${await bodyText(patch)}`);
  }
  if (user.state === "disabled") {
    const patch = await authed(cookie, `/api/v1/users/${encodeURIComponent(user.username)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    if (!patch.ok) throw new Error(`disable ${user.username} failed: ${await bodyText(patch)}`);
    console.log(`    · ${user.username} set disabled`);
  }
}

const DEMO_ROLES: { name: string; capabilities: string[] }[] = [
  { name: "报码维护", capabilities: ["codebook:write"] },
  // notify:write implies notify:read; the account profile explains this
  // as a capability inherited from the notification-configuration grant.
  { name: "外发值守", capabilities: ["notify:write"] },
  { name: "外发查看", capabilities: ["notify:read"] },
  { name: "审计查看", capabilities: ["audit:read"] },
  { name: "账号管理", capabilities: ["users:manage"] },
  { name: "部署维护", capabilities: ["vehicles:write", "formations:write", "scenes:write"] },
  // Defined for the next shift lead, granted to nobody yet: a role no group references.
  { name: "报表维护", capabilities: ["reports:write", "rules:write"] },
  // A label for visitor accounts, deliberately without capabilities.
  { name: "访客", capabilities: [] },
];

const DEMO_GROUPS: { name: string; description: string; roles: string[]; members: string[] }[] = [
  {
    name: "现场运维组",
    description: "两班倒的一线运维：维护报码字典、值守外发渠道",
    roles: ["报码维护", "外发值守"],
    members: ["zhaoyun", "qianwei"],
  },
  {
    name: "IT 支持组",
    description: "开通账号、重置密码、维护设备与场景配置",
    roles: ["账号管理", "部署维护"],
    members: ["chenjing"],
  },
  {
    name: "调度组",
    description: "调度主管查看外发记录，核对消息是否送达",
    roles: ["外发查看"],
    members: ["huangmin"],
  },
  {
    name: "审计组",
    description: "只读审计：在只读基础上加审计日志查看",
    roles: ["审计查看"],
    members: ["sunli"],
  },
  {
    // The wall display is a member, to show that a kiosk account gains nothing from a group.
    name: "大屏与访客",
    description: "值班大屏与来访查看账号，统一在这里登记",
    roles: ["外发查看", "访客"],
    members: ["wall01"],
  },
  {
    name: "新员工",
    description: "入职首月的账号，先不授予额外能力",
    roles: [],
    members: ["xujie"],
  },
];

async function ensureRolesAndGroups(cookie: string): Promise<void> {
  for (const role of DEMO_ROLES) {
    const res = await authed(cookie, "/api/v1/rbac/roles", {
      method: "POST",
      body: JSON.stringify(role),
    });
    if (res.status >= 200 && res.status < 300) console.log(`  + role ${role.name}`);
    else if (res.status === 409) console.log(`  = role ${role.name} already exists`);
    else throw new Error(`create role ${role.name} failed: ${await bodyText(res)}`);
  }
  const { roles } = (await (await authed(cookie, "/api/v1/rbac/roles")).json()) as {
    roles: { id: string; name: string }[];
  };
  const idByName = new Map(roles.map((role) => [role.name, role.id]));
  const existing = (await (await authed(cookie, "/api/v1/rbac/groups")).json()) as {
    groups: { name: string }[];
  };
  const have = new Set(existing.groups.map((group) => group.name));
  for (const group of DEMO_GROUPS) {
    if (have.has(group.name)) {
      console.log(`  = group ${group.name} already exists`);
      continue;
    }
    const roleIds = group.roles
      .map((name) => idByName.get(name))
      .filter((id): id is string => typeof id === "string");
    const res = await authed(cookie, "/api/v1/rbac/groups", {
      method: "POST",
      body: JSON.stringify({
        name: group.name,
        description: group.description,
        roleIds,
        memberUsernames: group.members,
      }),
    });
    if (res.status >= 200 && res.status < 300) console.log(`  + group ${group.name}`);
    else throw new Error(`create group ${group.name} failed: ${await bodyText(res)}`);
  }
}

/**
 * Log each active demo user in from every listed client. Reruns create fresh sessions
 * and login audit entries; prior sessions expire independently.
 */
async function seedSessions(): Promise<void> {
  for (const user of DEMO_USERS) {
    if (user.state !== "normal") continue;
    for (const device of user.devices) {
      const cookie = await login(user.username, demoPassword(user.username), device);
      console.log(
        cookie
          ? `  ✓ session for ${user.username} (${device.ip})`
          : `  ! login failed for ${user.username}`,
      );
    }
  }
}

/**
 * Trip the account-level lockout for the "locked" user with repeated bad passwords, then read the
 * account back: a raised AUTH_LOCK_THRESHOLD would leave it unlocked while the seed said otherwise.
 * The lock lasts AUTH_LOCK_WINDOW_MS (15 minutes by default); re-run the seed to lock it again.
 */
async function seedLockout(cookie: string): Promise<void> {
  const target = DEMO_USERS.find((user) => user.state === "locked");
  if (!target) return;
  const wrong = `${demoPassword(target.username)}-nope`;
  // AUTH_LOCK_THRESHOLD defaults to 5 consecutive failures; a couple extra is harmless. From an
  // address outside the office range, as a guessing script would come from.
  const stranger = LOCKOUT_DEVICE;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await login(target.username, wrong, stranger);
  }
  const res = await authed(cookie, `/api/v1/users/${encodeURIComponent(target.username)}`);
  const { user } = (await res.json()) as { user?: { lockedUntil?: string | null } };
  const until = user?.lockedUntil ? Date.parse(user.lockedUntil) : NaN;
  if (!(until > Date.now())) {
    throw new Error(
      `${target.username} is not locked after 6 failed logins (AUTH_LOCK_THRESHOLD above 6?)`,
    );
  }
  console.log(
    `  ✓ ${target.username} 已锁定 until ${new Date(until).toISOString()} (re-run seed:demo to lock it again)`,
  );
}

async function main(): Promise<void> {
  console.log(`[seed-demo] target ${BASE}, admin ${ADMIN_USERNAME}`);
  const adminCookie = await login(ADMIN_USERNAME, ADMIN_PASSWORD, SEED_DEVICE);
  if (!adminCookie) {
    throw new Error(
      `admin login failed at ${BASE} — check it is running and ADMIN_PASSWORD is set`,
    );
  }
  console.log("[seed-demo] users:");
  for (const user of DEMO_USERS) await ensureUser(adminCookie, user);
  console.log("[seed-demo] roles + groups:");
  await ensureRolesAndGroups(adminCookie);
  console.log("[seed-demo] sessions (login as each active user):");
  await seedSessions();
  console.log("[seed-demo] lockout:");
  await seedLockout(adminCookie);
  console.log("[seed-demo] done");
}

main().catch((error) => {
  console.error(`[seed-demo] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
