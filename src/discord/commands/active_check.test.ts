import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FieldValue } from "firebase-admin/firestore";
import { ApplicationCommandOptionType as Option, InteractionResponseType, MessageFlags } from "discord-api-types/v10";
import type { Command, MessageComponentInteraction } from "../commands_handler";
import type { DiscordClient } from "../discord_utils";
import { DiscordIdType } from "../settings_db";
import ActiveCheckDB, { ActiveCheck } from "../utill/active-check-db";
import handler, { activeCheckConfigHandler, sendActiveCheckReminder } from "./active_check";

vi.mock("./dashboard", () => ({}));
vi.mock("../../db/events_db", () => ({}));
vi.mock("../../db/madden_db", () => ({}));

// Keep the command and transaction logic real, substituting just the two documents.
const { settings, checks } = vi.hoisted(() => {
  function document() {
    let data: Record<string, unknown> | undefined;
    return {
      get: async () => ({ exists: !!data, data: () => data, get: (key: string) => data?.[key] }),
      set: (value: Record<string, unknown>) => { data = value; },
      update: (value: Record<string, unknown>) => {
        data = { ...data, ...value };
        for (const key of Object.keys(value)) {
          if (value[key] === FieldValue.delete()) delete data[key];
        }
      },
      delete: () => { data = undefined; },
    };
  }
  return { settings: document(), checks: document() };
});

vi.mock("../../db/firebase", () => {
  const transaction = {
    get: (ref: typeof checks) => ref.get(),
    set: (ref: typeof checks, value: Record<string, unknown>) => ref.set(value),
    update: (ref: typeof checks, value: Record<string, unknown>) => ref.update(value),
    delete: (ref: typeof checks) => ref.delete(),
  };
  return {
    default: {
      collection: (name: string) => ({ doc: () => name === "league_settings" ? settings : checks }),
      runTransaction: (fn: (tx: typeof transaction) => Promise<unknown>) => fn(transaction),
    },
  };
});

const channel = { id: "10", id_type: DiscordIdType.CHANNEL } as const;
const messageId = { id: "20", id_type: DiscordIdType.MESSAGE } as const;
const config = {
  channel, commissionerRole: { id: "30", id_type: DiscordIdType.ROLE },
  message: "Still playing? @everyone", notifyInterval: 4,
};
const check: ActiveCheck = {
  channel, messageId, message: config.message, notifyInterval: 4,
  participants: ["41", "42"], pending: ["41", "42"], nextReminderAt: 1000,
};
const post = vi.fn().mockResolvedValue(messageId);
const exists = vi.fn().mockResolvedValue(true);
const client = { createComponentMessage: post, checkMessageExists: exists } as unknown as DiscordClient;
const command = { guild_id: "1", token: "token" } as Command;

function configure(extra: object[] = []) {
  return activeCheckConfigHandler.handleCommand({
    ...command, data: { options: [
      { type: Option.Channel, name: "channel", value: "10" },
      { type: Option.Role, name: "commissioner_role", value: "30" },
      ...extra,
    ] },
  } as Command);
}

async function start() {
  const reply = Promise.withResolvers<string>();
  const response = await handler.handleCommand(command, {
    ...client, editOriginalInteraction: async (_, body) => reply.resolve(body.content),
  });
  expect(response).toMatchObject({ type: InteractionResponseType.DeferredChannelMessageWithSource, data: { flags: MessageFlags.Ephemeral } });
  return reply.promise;
}

function end(roles: string[], id = "20") {
  return handler.handleInteraction({
    guild_id: "1", message_id: id, custom_id: "active_check_end", member: { roles },
  } as MessageComponentInteraction, client);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1000 });
  checks.delete();
  settings.set({ commands: { activeCheck: config, teams: { assignments: {
    a: { discord_user: { id: "41" } }, b: { discord_user: { id: "42" } },
    c: { discord_user: { id: "41" } }, d: { discord_role: { id: "43" } },
  } } } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("stores the role and channel with a default message and 12-hour interval", async () => {
  await configure();
  expect((await settings.get()).data()).toMatchObject({
    commands: { activeCheck: { channel, commissionerRole: config.commissionerRole,
      message: expect.stringContaining("I'm Active"), notifyInterval: 12 } },
  });
});

it("accepts custom text and a positive interval, and rejects zero", async () => {
  await configure([{ type: Option.String, name: "message", value: "Ready?" },
    { type: Option.Integer, name: "notify_interval", value: 2 }]);
  const invalid = await configure([{ type: Option.Integer, name: "notify_interval", value: 0 }]);
  expect(invalid.data.content).toMatch(/whole hour/);
  expect((await settings.get()).data()).toMatchObject({ commands: { activeCheck: { message: "Ready?", notifyInterval: 2 } } });
});

it("posts two buttons once and only mentions unique assigned users", async () => {
  await start();
  expect(await start()).toContain("already open");
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(channel, expect.objectContaining({
    content: expect.stringContaining(config.message),
    allowed_mentions: { users: ["41", "42"] },
    components: [expect.objectContaining({ components: [
      expect.objectContaining({ custom_id: "active_check_in" }),
      expect.objectContaining({ custom_id: "active_check_end" }),
    ] })],
  }));
  expect((await checks.get()).data()).toEqual({ ...check, nextReminderAt: 1000 + 4 * 3600000 });
});

it("requires configuration and at least one assigned user", async () => {
  settings.delete();
  expect(await start()).toContain("/active_check_config");
  await configure();
  expect(await start()).toContain("/teams assign");
  expect(post).not.toHaveBeenCalled();
});

it("rejects stale buttons, unassigned users and duplicate check-ins", async () => {
  checks.set(check);
  expect(await ActiveCheckDB.checkIn("1", "old", "41")).toBe("closed");
  expect(await ActiveCheckDB.checkIn("1", "20", "43")).toBe("unassigned");
  expect(await ActiveCheckDB.checkIn("1", "20", "41")).toBe("checked");
  expect(await ActiveCheckDB.checkIn("1", "20", "41")).toBe("already");
  expect((await checks.get()).get("pending")).toEqual(["42"]);
});

it("acknowledges the assigned member privately and saves their check-in", async () => {
  checks.set(check);
  const reply = Promise.withResolvers<string>();
  const response = await handler.handleInteraction({
    guild_id: "1", message_id: "20", custom_id: "active_check_in", member: { user: { id: "41" } },
  } as MessageComponentInteraction, {
    ...client, editOriginalInteraction: async (_, body) => reply.resolve(body.content),
  });
  expect(response).toMatchObject({
    type: InteractionResponseType.DeferredChannelMessageWithSource, data: { flags: MessageFlags.Ephemeral },
  });
  expect(await reply.promise).toContain("checked in as active");
  expect((await checks.get()).get("pending")).toEqual(["42"]);
});

it("checks the latest responses before sending a due reminder and skips duplicate jobs", async () => {
  checks.set(check);
  await ActiveCheckDB.checkIn("1", "20", "41");
  await sendActiveCheckReminder("1", check, client);
  await sendActiveCheckReminder("1", check, client);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(channel, {
    content: expect.stringContaining("https://discord.com/channels/1/10/20"),
    allowed_mentions: { users: ["42"] },
  });
  expect(post.mock.calls[0][1].content).not.toContain("<@41>");
});

it("retries a failed reminder on the next run and retires a deleted post", async () => {
  checks.set(check);
  post.mockRejectedValueOnce(new Error("Discord unavailable"));
  await expect(sendActiveCheckReminder("1", check, client)).rejects.toThrow("Discord unavailable");
  await sendActiveCheckReminder("1", check, client);
  expect(post).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(4 * 3600000);
  exists.mockResolvedValueOnce(false);
  await sendActiveCheckReminder("1", check, client);
  expect((await checks.get()).exists).toBe(false);
  expect(post).toHaveBeenCalledTimes(2);
});

it("denies non-commissioners privately and replaces the original post with only missing members", async () => {
  checks.set(check);
  await ActiveCheckDB.checkIn("1", "20", "41");
  expect(await end(["other"])).toMatchObject({
    data: { flags: MessageFlags.Ephemeral, content: expect.stringContaining("<@&30>") },
  });
  expect((await end(["30"], "old")).data).toMatchObject({ content: expect.stringContaining("no longer open") });
  const result = await end(["30"]);
  expect(result).toMatchObject({ type: InteractionResponseType.UpdateMessage,
    data: { components: [], allowed_mentions: { parse: [] }, content: expect.stringContaining("<@42>") } });
  expect(result.data).toMatchObject({ content: expect.not.stringContaining("<@41>") });
  await sendActiveCheckReminder("1", check, client);
  expect(post).not.toHaveBeenCalled();
});

it("handles full participation and stops reminders", async () => {
  checks.set({ ...check, pending: ["41"] });
  await ActiveCheckDB.checkIn("1", "20", "41");
  await sendActiveCheckReminder("1", check, client);
  expect(post).not.toHaveBeenCalled();
  expect((await end(["30"])).data).toMatchObject({ content: expect.stringContaining("Everyone checked in") });
});
