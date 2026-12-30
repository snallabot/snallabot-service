import {
  ApplicationCommandOptionType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  InteractionContextType,
  InteractionResponseType,
  MessageFlags,
  PermissionFlagsBits,
  RESTPostAPIApplicationCommandsJSONBody,
} from "discord-api-types/v10";
import type { Command, MessageComponentInteraction } from "../commands_handler";
import { createMessageResponse, deferMessageInvisible, DiscordClient } from "../discord_utils";
import LeagueSettingsDB, { DiscordIdType, MessageId } from "../settings_db";
import ActiveCheckDB, { ActiveCheck } from "../utill/active-check-db";

const DEFAULT_INTERVAL = 12;
const DEFAULT_MESSAGE = "Are you still playing this season? Select **I'm Active** on the check to confirm.";
const MAX_MESSAGE_LENGTH = 1000; // Leave room for 32 mentions and the reminder link.
const privateReply = (content: string) =>
  createMessageResponse(content, { flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } });

// A post or several simultaneous check-ins can take longer than Discord's
// three-second interaction deadline.
function deferredReply(client: DiscordClient, token: string, result: Promise<string>, failure: string) {
  void result.catch(error => {
    console.error(failure, error);
    return failure;
  }).then(content => client.editOriginalInteraction(token, { content, allowed_mentions: { parse: [] } }));
  return deferMessageInvisible();
}

export const activeCheckConfigHandler = {
  commandDefinition(): RESTPostAPIApplicationCommandsJSONBody {
    return {
      name: "active_check_config",
      description: "Set the active check channel, commissioner role and reminders",
      contexts: [InteractionContextType.Guild],
      default_member_permissions: PermissionFlagsBits.ManageGuild.toString(),
      options: [
        {
          name: "channel",
          description: "Channel for active checks and reminders",
          type: ApplicationCommandOptionType.Channel,
          channel_types: [ChannelType.GuildText],
          required: true,
        },
        {
          name: "commissioner_role",
          description: "Only members with this role can end an active check",
          type: ApplicationCommandOptionType.Role,
          required: true,
        },
        {
          name: "notify_interval",
          description: "Hours between reminders (default 12)",
          type: ApplicationCommandOptionType.Integer,
          min_value: 1,
        },
        {
          name: "message",
          description: "Custom announcement and reminder text (leave blank for the default)",
          type: ApplicationCommandOptionType.String,
          max_length: MAX_MESSAGE_LENGTH,
        },
      ],
    };
  },

  async handleCommand({ guild_id, data }: Command) {
    const option = (name: string) => data.options?.find(o => o.name === name);
    const channel = option("channel");
    const role = option("commissioner_role");
    const interval = option("notify_interval");
    const custom = option("message");
    if (channel?.type !== ApplicationCommandOptionType.Channel ||
        role?.type !== ApplicationCommandOptionType.Role || role.value === guild_id) {
      return privateReply("Choose a text channel and a commissioner role other than @everyone.");
    }
    const notifyInterval = interval?.type === ApplicationCommandOptionType.Integer ? interval.value : DEFAULT_INTERVAL;
    if (!Number.isInteger(notifyInterval) || notifyInterval < 1) {
      return privateReply("Choose a reminder interval of at least one whole hour.");
    }
    const message = (custom?.type === ApplicationCommandOptionType.String && custom.value.trim()) || DEFAULT_MESSAGE;
    await LeagueSettingsDB.configureActiveCheck(guild_id, {
      channel: { id: channel.value, id_type: DiscordIdType.CHANNEL },
      commissionerRole: { id: role.value, id_type: DiscordIdType.ROLE },
      notifyInterval,
      message,
    });
    return privateReply([
      `Run /active_check to post in <#${channel.value}>.`,
      `Reminders go out every ${notifyInterval} hour${notifyInterval === 1 ? "" : "s"}.`,
      `Only <@&${role.value}> can end the check.`,
    ].join("\n"));
  },
};

function mentions(ids: string[]) {
  return ids.map(id => `<@${id}>`).join(" ");
}

function checkLink(guildId: string, check: ActiveCheck) {
  return `https://discord.com/channels/${guildId}/${check.channel.id}/${check.messageId.id}`;
}

async function startActiveCheck(guildId: string, client: DiscordClient) {
  const { commands } = await LeagueSettingsDB.getLeagueSettings(guildId);
  const config = commands.activeCheck;
  if (!config?.channel || !config.commissionerRole) {
    return "Run /active_check_config first to choose a channel and commissioner role.";
  }
  const assignments = Object.values(commands.teams?.assignments ?? {});
  const participants = [...new Set(assignments.flatMap(a => a.discord_user?.id ? [a.discord_user.id] : []))];
  if (!participants.length) return "Assign users to teams with /teams assign before starting an active check.";

  let reservation = await ActiveCheckDB.reserve(guildId);
  const previous = reservation.existing;
  if (previous && !await client.checkMessageExists(previous.channel, previous.messageId)) {
    reservation = await ActiveCheckDB.reserve(guildId, previous.messageId.id);
  }
  if (reservation.existing) return `An active check is already open. ${checkLink(guildId, reservation.existing)}`;
  const { startingAt } = reservation;
  if (startingAt === undefined) return "An active check is already being posted.";

  const { channel, notifyInterval, message } = config;
  let messageId: MessageId | undefined;
  try {
    messageId = await client.createComponentMessage(channel, {
      content: `# Active Check\n${message}\n\n${mentions(participants)}`,
      allowed_mentions: { users: participants },
      components: [{
        type: ComponentType.ActionRow,
        components: [
          { type: ComponentType.Button, style: ButtonStyle.Success, custom_id: "active_check_in", label: "I'm Active" },
          { type: ComponentType.Button, style: ButtonStyle.Danger, custom_id: "active_check_end", label: "End Active Check" },
        ],
      }],
    });
    await ActiveCheckDB.finishStart(guildId, startingAt, {
      channel, messageId, notifyInterval, message, participants, pending: participants,
    });
    return `Active check posted in <#${channel.id}> for ${participants.length} team members.`;
  } catch (error) {
    await Promise.allSettled([
      ActiveCheckDB.finishStart(guildId, startingAt),
      messageId && client.deleteMessage(channel, messageId),
    ]);
    throw error;
  }
}

export async function sendActiveCheckReminder(guildId: string, check: ActiveCheck, client: DiscordClient) {
  if (!await client.checkMessageExists(check.channel, check.messageId)) {
    await ActiveCheckDB.end(guildId, check.messageId.id);
    return;
  }
  const claimed = await ActiveCheckDB.claimReminder(guildId, check.messageId.id);
  if (!claimed) return;
  try {
    await client.createComponentMessage(claimed.channel, {
      content: `**Active check reminder**\n${claimed.message}\n${mentions(claimed.pending)}\n[Check in here](${checkLink(guildId, claimed)})`,
      allowed_mentions: { users: claimed.pending },
    });
  } catch (error) {
    await ActiveCheckDB.retryReminder(guildId, claimed);
    throw error;
  }
}

export default {
  commandDefinition(): RESTPostAPIApplicationCommandsJSONBody {
    return {
      name: "active_check",
      description: "Post an active check for everyone assigned to a team",
      contexts: [InteractionContextType.Guild],
    };
  },

  async handleCommand({ guild_id, token }: Command, client: DiscordClient) {
    return deferredReply(client, token, startActiveCheck(guild_id, client),
      "Could not post the active check. Check the configured channel and my permissions, then try again.");
  },

  async handleInteraction({ custom_id, guild_id, message_id, member, token }: MessageComponentInteraction, client: DiscordClient) {
    if (custom_id === "active_check_in") {
      const replies = {
        checked: "You're checked in as active!",
        already: "You're already checked in.",
        unassigned: "You weren't assigned to a team when this active check started.",
        closed: "This active check is no longer open.",
      };
      const result = ActiveCheckDB.checkIn(guild_id, message_id, member.user.id).then(status => replies[status]);
      return deferredReply(client, token, result, "Could not record your check-in. Please try again.");
    }

    if (custom_id !== "active_check_end") return privateReply("Unknown active check action.");
    const settings = await LeagueSettingsDB.getLeagueSettings(guild_id);
    const role = settings.commands.activeCheck?.commissionerRole;
    if (!role || !member.roles.includes(role.id)) {
      return privateReply(`Only members with the commissioner role${role ? ` <@&${role.id}>` : ""} can end this active check.`);
    }
    const check = await ActiveCheckDB.end(guild_id, message_id);
    if (!check) return privateReply("This active check is no longer open.");

    const missed = check.pending.length ? `**Did not check in**\n${mentions(check.pending)}` : "Everyone checked in!";
    return {
      type: InteractionResponseType.UpdateMessage,
      data: {
        content: `# Active Check Ended\n${check.participants.length - check.pending.length} of ${check.participants.length} checked in.\n\n${missed}`,
        components: [],
        allowed_mentions: { parse: [] },
      },
    };
  },
};
