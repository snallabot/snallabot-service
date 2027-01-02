import {
  Autocomplete,
  Command,
  MessageComponentInteraction,
} from "../commands_handler";
import {
  createMessageResponse,
  DiscordClient,
  NoConnectedLeagueError,
  devEmoji,
} from "../discord_utils";
import LeagueSettingsDB, {
  ChannelId,
  DiscordIdType,
  RoleId,
} from "../settings_db";
import TradeDB, {
  TradeAsset,
  TradeStatus,
  TradeSubmission,
  TradeVote,
} from "../trade_db";
import MaddenDB from "../../db/madden_db";
import { MADDEN_SEASON, Player } from "../../export/madden_league_types";
import { discordLeagueView } from "../../db/view";
import { retrieveTeam } from "./teams";
import fuzzysort from "fuzzysort";
import {
  APIApplicationCommandInteractionDataIntegerOption,
  APIApplicationCommandInteractionDataStringOption,
  APIApplicationCommandInteractionDataSubcommandOption,
  APIMessageStringSelectInteractionData,
  APIApplicationCommandInteractionDataChannelOption,
  APIApplicationCommandInteractionDataRoleOption,
  ApplicationCommandOptionType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  InteractionResponseType,
  RESTPostAPIApplicationCommandsJSONBody,
} from "discord-api-types/v10";
import { buildPlayerCard } from "./player";
const TEAM_A_PLAYER_OPTIONS = [
  "team_a_player_1",
  "team_a_player_2",
  "team_a_player_3",
];
const TEAM_B_PLAYER_OPTIONS = [
  "team_b_player_1",
  "team_b_player_2",
  "team_b_player_3",
];
const TEAM_A_PICK_OPTIONS = ["team_a_pick_1", "team_a_pick_2", "team_a_pick_3"];
const TEAM_B_PICK_OPTIONS = ["team_b_pick_1", "team_b_pick_2", "team_b_pick_3"];

function optionMap(
  subcommand: APIApplicationCommandInteractionDataSubcommandOption,
) {
  return new Map(
    (subcommand.options || []).map((option) => [option.name, option]),
  );
}

function stringOption(
  options: Map<string, any>,
  name: string,
): string | undefined {
  return (
    options.get(name) as
    APIApplicationCommandInteractionDataStringOption | undefined
  )?.value;
}

function playerAsset(player: Player): TradeAsset {
  return {
    type: "PLAYER",
    rosterId: player.rosterId,
    name: `${player.firstName} ${player.lastName}`,
    position: player.position,
    age: player.age,
    overall: player.playerBestOvr,
    devTrait: player.devTrait,
    yearsPro: player.yearsPro
  };
}

function assetLine(asset: TradeAsset, useHiddenTrait: boolean) {
  if (asset.type === "PICK") return `>  **${asset.label}**`;
  const dev = asset.dev ? asset.dev : devEmoji(asset.devTrait, asset.yearsPro, useHiddenTrait)
  return `> ${dev} **${asset.position} ${asset.name}** — ${asset.overall} OVR | Age ${asset.age}`;
}

const statusEmojis: Record<TradeStatus, string> = {
  [TradeStatus.APPROVED]: "✅",
  [TradeStatus.PENDING]: "⏳",
  [TradeStatus.REJECTED]: "❌",
};

const headerMessage: Record<TradeStatus, string> = {
  [TradeStatus.APPROVED]: "Trade Approved",
  [TradeStatus.PENDING]: "Trade Submission",
  [TradeStatus.REJECTED]: "Trade Rejected",
};
function formatVotes(votes: Record<string, TradeVote>) {
  const approvals = Object.entries(votes)
    .filter(([, vote]) => vote === TradeVote.APPROVE)
    .map(([userId]) => `<@${userId}>`)
    .join(",");

  const rejections = Object.entries(votes)
    .filter(([, vote]) => vote === TradeVote.REJECT)
    .map(([userId]) => `<@${userId}>`)
    .join(",");

  return [
    `✅ **Approved:** ${approvals || "None"}`,
    `❌ **Rejected:** ${rejections || "None"}`,
  ].join("\n");
}

function tradeMessage(trade: TradeSubmission, tradeCommitteeRole: RoleId, useHidden: boolean) {
  const approvals = Object.values(trade.votes).filter(
    (vote) => vote === TradeVote.APPROVE,
  ).length;
  const rejections = Object.values(trade.votes).filter(
    (vote) => vote === TradeVote.REJECT,
  ).length;
  return [
    `# ${headerMessage[trade.status]}`,
    `## ${trade.teamA.name} Receives`,
    trade.teamA.assets.map(a => assetLine(a, useHidden)).join("\n"),
    `## ${trade.teamB.name} Receives`,
    trade.teamB.assets.map(a => assetLine(a, useHidden)).join("\n"),
    `**Submitted by:** <@${trade.submittedBy}>`,
    `**<@&${tradeCommitteeRole.id}> votes:** ✅ ${approvals} Approve | ❌ ${rejections} Reject`,
    `**Required approvals:** ${trade.requiredApprovals}`,
    formatVotes(trade.votes),
    `**Status:** ${statusEmojis[trade.status]} ${trade.status}`,
  ].join("\n\n");
}

function voteComponents(trade: TradeSubmission) {
  const disabled = trade.status !== TradeStatus.PENDING;
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Success,
          label: "Approve",
          custom_id: `trade_vote:${trade.id}:${TradeVote.APPROVE}`,
          disabled,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Danger,
          label: "Reject",
          custom_id: `trade_vote:${trade.id}:${TradeVote.REJECT}`,
          disabled,
        },
      ],
    },
  ];
}

function playerOverviewComponent(trade: TradeSubmission) {
  const players = [...trade.teamA.assets, ...trade.teamB.assets].filter(
    (asset): asset is Extract<TradeAsset, { type: "PLAYER" }> =>
      asset.type === "PLAYER",
  );

  if (players.length === 0) {
    return [];
  }
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.StringSelect,
          custom_id: `trade_player:${trade.id}`,
          placeholder: "View a player in this trade",
          min_values: 1,
          max_values: 1,
          options: players.map((player) => ({
            label: `${player.position} ${player.name}`,
            description: `${player.overall} OVR • Age ${player.age}`,
            value: String(player.rosterId),
          })),
        },
      ],
    },
  ];
}

function tradeComponents(trade: TradeSubmission) {
  return [...voteComponents(trade), ...playerOverviewComponent(trade)];
}

async function buildAndShowTradePlayerCard(
  rosterId: number,
  interaction: MessageComponentInteraction,
  client: DiscordClient,
) {
  try {
    const payload = await buildPlayerCard(rosterId, interaction.guild_id);

    await client.editOriginalInteraction(interaction.token, payload);
  } catch (error) {
    throw new Error("Was not able to build player card");
  }
}
async function playerChoices(query: string, leagueId: string, teamId?: number) {
  const [players, teams] = await Promise.all([
    MaddenDB.getLatestPlayers(leagueId),
    MaddenDB.getLatestTeams(leagueId),
  ]);
  const searchable = players
    .filter(
      (player) =>
        teamId == null ||
        Number(player.teamId) === teams.getTeamForId(teamId).teamId,
    )
    .map((player) => ({
      ...player,
      teamAbbr:
        player.teamId === "0"
          ? ""
          : teams.getTeamForId(Number(player.teamId)).abbrName,
    }));
  return fuzzysort
    .go(query, searchable, {
      keys: ["firstName", "lastName", "position", "teamAbbr"],
      threshold: 0.4,
      limit: 25,
    })
    .map((result) => ({
      name: `${result.obj.teamAbbr} • ${result.obj.position} ${result.obj.firstName} ${result.obj.lastName}`,
      value: result.obj.rosterId,
    }));
}

function submitOption(name: string, description: string, required = false) {
  return {
    type: ApplicationCommandOptionType.String as const,
    name,
    description,
    required,
    autocomplete: true as const,
  };
}
export default {
  async handleCommand(command: Command, client: DiscordClient) {
    const subcommand = command.data.options?.[0] as
      APIApplicationCommandInteractionDataSubcommandOption | undefined;
    if (!subcommand) throw new Error("Trade command is missing its subcommand");
    const options = optionMap(subcommand);

    if (subcommand.name === "configure") {
      const channelValue = (
        options.get(
          "channel",
        ) as APIApplicationCommandInteractionDataChannelOption
      ).value;
      const roleValue = (
        options.get(
          "trade_committee_role",
        ) as APIApplicationCommandInteractionDataRoleOption
      ).value;
      const requiredApprovals = Number(
        (
          options.get(
            "required_approvals",
          ) as APIApplicationCommandInteractionDataIntegerOption
        ).value,
      );
      const acceptedChannelValue = (
        options.get("accepted_trades_channel") as
        APIApplicationCommandInteractionDataChannelOption | undefined
      )?.value;

      const declinedChannelValue = (
        options.get("declined_trades_channel") as
        APIApplicationCommandInteractionDataChannelOption | undefined
      )?.value;

      const channel: ChannelId = {
        id: channelValue,
        id_type: DiscordIdType.CHANNEL,
      };
      const tradeCommitteeRole: RoleId = {
        id: roleValue,
        id_type: DiscordIdType.ROLE,
      };
      const acceptedChannel: ChannelId = {
        id: acceptedChannelValue ?? channelValue,
        id_type: DiscordIdType.CHANNEL,
      };
      const declinedChannel: ChannelId = {
        id: declinedChannelValue ?? channelValue,
        id_type: DiscordIdType.CHANNEL,
      };
      await LeagueSettingsDB.configureTrade(command.guild_id, {
        channel,
        tradeCommitteeRole: tradeCommitteeRole,
        requiredApprovals,
        acceptedChannel,
        declinedChannel,
      });
      const acceptedMessage = acceptedChannelValue
        ? `<#${acceptedChannelValue}>`
        : `Submission Updates`;
      const declinedMessage = declinedChannelValue
        ? `<#${declinedChannelValue}>`
        : `Submission Updates`;
      return createMessageResponse(`Trade command is configured! Configuration:
- Trade Submissions: <#${channel.id}>
- Trade Committee Role: <@&${tradeCommitteeRole.id}>
- Required Approvals: ${requiredApprovals}
- Accepted Trades: ${acceptedMessage}
- Declined Trades: ${declinedMessage}`);
    } else if (subcommand.name === "submit") {
      const settings = await LeagueSettingsDB.getLeagueSettings(
        command.guild_id,
      );
      const tradeConfig = settings.commands.trade;
      if (!tradeConfig)
        throw new Error(
          "Trade approvals are not configured. Run /trade configure first",
        );
      const leagueId = settings.commands.madden_league?.league_id;
      if (!leagueId) throw new NoConnectedLeagueError(command.guild_id);

      const teams = await MaddenDB.getLatestTeams(leagueId);
      const teamA = retrieveTeam(stringOption(options, "team_a")!, teams);
      const teamB = retrieveTeam(stringOption(options, "team_b")!, teams);
      if (teamA.teamId === teamB.teamId)
        throw new Error("A team cannot trade with itself");

      async function assetsFor(
        playerOptionNames: string[],
        pickOptionNames: string[],
        expectedTeamId: number,
        teamName: string,
      ) {
        const playerIds = playerOptionNames
          .map((name) => stringOption(options, name))
          .filter((id): id is string => !!id);
        const players = await Promise.all(
          playerIds.map((id) => MaddenDB.getPlayer(leagueId!, id)),
        );
        if (players.some((player) => player.teamId !== expectedTeamId))
          throw new Error(
            `One or more selected players are not on the ${teamName}`,
          );
        const picks: TradeAsset[] = pickOptionNames
          .map((name) => stringOption(options, name))
          .filter((pick): pick is string => !!pick)
          .map((label) => ({ type: "PICK", label }));
        return [
          ...players.map((player) =>
            playerAsset(
              player
            ),
          ),
          ...picks,
        ];
      }

      const [teamAAssets, teamBAssets] = await Promise.all([
        assetsFor(
          TEAM_A_PLAYER_OPTIONS,
          TEAM_A_PICK_OPTIONS,
          teamA.teamId,
          teamA.displayName,
        ),
        assetsFor(
          TEAM_B_PLAYER_OPTIONS,
          TEAM_B_PICK_OPTIONS,
          teamB.teamId,
          teamB.displayName,
        ),
      ]);
      if (teamAAssets.length === 0 || teamBAssets.length === 0)
        throw new Error("Each team must send at least one player or pick");

      const trade = await TradeDB.create({
        guildId: command.guild_id,
        leagueId,
        submittedBy: command.member.user.id,
        teamA: {
          id: teamA.teamId,
          name: teamA.displayName,
          assets: teamBAssets,
        },
        teamB: {
          id: teamB.teamId,
          name: teamB.displayName,
          assets: teamAAssets,
        },
        votes: {},
        requiredApprovals: tradeConfig.requiredApprovals,
        status: TradeStatus.PENDING,
        createdAt: Date.now(),
      });
      try {
        const playerConfiguration = settings?.commands?.player ?? {
          useHiddenDevs: true,
        };
        const messageId = await client.createComponentMessage(
          tradeConfig.channel,
          {
            content: tradeMessage(trade, tradeConfig.tradeCommitteeRole, playerConfiguration.useHiddenDevs),
            components: tradeComponents(trade),
            allowed_mentions: { parse: ["roles"] },
          },
        );
        await TradeDB.attachMessage(trade.id, messageId);
      } catch (error) {
        await TradeDB.delete(trade.id);
        return createMessageResponse(`Trade could not be created ${error}`);
      }
      return createMessageResponse(
        `Trade submitted for Trade Committee approval in <#${tradeConfig.channel.id}>.`,
      );
    } else {
      throw new Error(`Unknown trade subcommand ${subcommand.name}`);
    }
  },

  commandDefinition(): RESTPostAPIApplicationCommandsJSONBody {
    const team = (name: string, description: string) =>
      submitOption(name, description, true);
    const player = (name: string, teamLabel: string, number: number) =>
      submitOption(name, `${teamLabel} player ${number} (optional)`);
    const pick = (name: string, teamLabel: string, number: number) =>
      submitOption(name, `${teamLabel} draft pick ${number} (optional)`);
    return {
      name: "trade",
      description: "Configure and submit trades for Trade Committee approval",
      options: [
        {
          type: ApplicationCommandOptionType.Subcommand,
          name: "configure",
          description:
            "Configure the trade channel, Trade Committee role, and approval count",
          options: [
            {
              type: ApplicationCommandOptionType.Channel,
              name: "channel",
              description: "Channel where trades are posted",
              required: true,
              channel_types: [ChannelType.GuildText],
            },
            {
              type: ApplicationCommandOptionType.Role,
              name: "trade_committee_role",
              description: "Role allowed to vote",
              required: true,
            },
            {
              type: ApplicationCommandOptionType.Integer,
              name: "required_approvals",
              description: "Approvals required to pass a trade",
              required: true,
              min_value: 1,
              max_value: 25,
            },
            {
              type: ApplicationCommandOptionType.Channel,
              name: "accepted_trades_channel",
              description: "Where trades will be sent when they are accepted",
              required: false,
            },
            {
              type: ApplicationCommandOptionType.Channel,
              name: "declined_trades_channel",
              description: "Where trades will be sent when they are accepted",
              required: false,
            },
          ],
        },
        {
          type: ApplicationCommandOptionType.Subcommand,
          name: "submit",
          description: "Submit a trade for Trade Committee approval",
          options: [
            team("team_a", "Team sending the first group of assets"),
            team("team_b", "Team sending the second group of assets"),
            player("team_a_player_1", "Team A", 1),
            player("team_a_player_2", "Team A", 2),
            player("team_a_player_3", "Team A", 3),
            pick("team_a_pick_1", "Team A", 1),
            pick("team_a_pick_2", "Team A", 2),
            pick("team_a_pick_3", "Team A", 3),
            player("team_b_player_1", "Team B", 1),
            player("team_b_player_2", "Team B", 2),
            player("team_b_player_3", "Team B", 3),
            pick("team_b_pick_1", "Team B", 1),
            pick("team_b_pick_2", "Team B", 2),
            pick("team_b_pick_3", "Team B", 3),
          ],
        },
      ],
    };
  },

  async choices(command: Autocomplete) {
    const subcommand = command.data.options?.[0] as
      APIApplicationCommandInteractionDataSubcommandOption | undefined;
    if (!subcommand || subcommand.name !== "submit") return [];
    const focused = subcommand.options?.find(
      (option) => "focused" in option && option.focused,
    ) as APIApplicationCommandInteractionDataStringOption | undefined;
    if (!focused) return [];
    const view = await discordLeagueView.createView(command.guild_id);
    if (!view?.leagueId) return [];
    const options = optionMap(subcommand);

    if (focused.name === "team_a" || focused.name === "team_b") {
      const teams = await MaddenDB.getLatestTeams(view.leagueId);
      const allTeams = teams
        .getLatestTeams()
        .sort((first, second) =>
          first.displayName.localeCompare(second.displayName),
        );
      const query = String(focused.value ?? "").trim();

      if (!query) {
        return allTeams.slice(0, 25).map((team) => ({
          name: team.displayName,
          value: String(team.teamId),
        }));
      }

      return fuzzysort
        .go(query, allTeams, {
          keys: ["cityName", "abbrName", "nickName", "displayName"],
          threshold: 0.2,
          limit: 25,
        })
        .map((result) => ({
          name: result.obj.displayName,
          value: String(result.obj.teamId),
        }));
    }
    if (
      TEAM_A_PLAYER_OPTIONS.includes(focused.name) ||
      TEAM_B_PLAYER_OPTIONS.includes(focused.name)
    ) {
      const side = focused.name.startsWith("team_a") ? "team_a" : "team_b";
      const teamId = Number(stringOption(options, side));
      return playerChoices(
        String(focused.value),
        view.leagueId,
        Number.isNaN(teamId) ? undefined : teamId,
      );
    }
    if (
      TEAM_A_PICK_OPTIONS.includes(focused.name) ||
      TEAM_B_PICK_OPTIONS.includes(focused.name)
    ) {
      const query = String(focused.value).toLowerCase();
      const ordinal = (round: number) =>
        round === 1
          ? "1st"
          : round === 2
            ? "2nd"
            : round === 3
              ? "3rd"
              : `${round}th`;
      const latestSeason = await MaddenDB.getLatestSeason(view.leagueId)
      const base = MADDEN_SEASON + 1 + latestSeason
      return [base, base + 1, base + 2]
        .flatMap((year) =>
          Array.from(
            { length: 7 },
            (_, index) => `${year} ${ordinal(index + 1)}-Round Pick`,
          ),
        )
        .filter((label) => label.toLowerCase().includes(query))
        .slice(0, 25)
        .map((label) => ({ name: label, value: label }));
    }
    return [];
  },

  async handleInteraction(
    interaction: MessageComponentInteraction,
    client: DiscordClient,
  ) {
    const settings = await LeagueSettingsDB.getLeagueSettings(
      interaction.guild_id,
    )
    const playerConfiguration = settings?.commands?.player ?? {
      useHiddenDevs: true,
    }
    const [action, tradeId, value] = interaction.custom_id.split(":");
    if (action === "trade_player") {
      const data = interaction.data as APIMessageStringSelectInteractionData;

      if (data.values.length != 1) {
        throw new Error("Expected exactly one selected trade player");
      }
      const rosterId = Number(data.values[0]);

      if (Number.isNaN(rosterId)) {
        throw new Error(`Invalid roster ID: ${data.values[0]}`);
      }
      void buildAndShowTradePlayerCard(rosterId, interaction, client);

      return {
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: {
          flags: 64,
        },
      };
    }

    if (action !== "trade_vote") {
      throw new Error(`Unknown trade interaction: ${action}`);
    }

    // * regular trade interaction
    const vote =
      value === TradeVote.APPROVE
        ? TradeVote.APPROVE
        : value === TradeVote.REJECT
          ? TradeVote.REJECT
          : undefined;
    if (!tradeId || !vote) {
      throw new Error("Invalid trade vote")
    }
    const config = settings.commands.trade;
    if (!config) {
      throw new Error("Trade approvals are not configured")
    }
    if (!interaction.member.roles.includes(config.tradeCommitteeRole.id)) {
      return {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "Only Trade Committee can vote on trades.",
          flags: 64,
        },
      };
    }

    const trade = await TradeDB.vote(tradeId, interaction.member.user.id, vote);
    if (trade.submittedBy === interaction.member.user.id) {
      return {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "You cant vote on your own trade silly",
          flags: 64,
        },
      };
    }
    try {
      if (
        trade.status === TradeStatus.APPROVED &&
        config.acceptedChannel?.id &&
        config.acceptedChannel.id !== config.channel.id
      ) {
        if (trade.messageId) {
          // it wont be it gets attached after creation of the message
          await client.deleteMessage(config.channel, trade.messageId);
        }
        await client.createMessage(
          config.acceptedChannel,
          tradeMessage(trade, config.tradeCommitteeRole, playerConfiguration.useHiddenDevs),
          ["users"],
        );
      }
      if (
        trade.status === TradeStatus.REJECTED &&
        config.declinedChannel?.id &&
        config.declinedChannel.id !== config.channel.id
      ) {
        if (trade.messageId) {
          await client.deleteMessage(config.channel, trade.messageId);
        }
        await client.createMessage(
          config.declinedChannel,
          tradeMessage(trade, config.tradeCommitteeRole, playerConfiguration.useHiddenDevs),
          ["users"],
        );
      }
    } catch (e) {
      return {
        type: InteractionResponseType.UpdateMessage,
        data: {
          content: `Error in processing trade ${e}`,
        },
      };
    }
    return {
      type: InteractionResponseType.UpdateMessage,
      data: {
        content: tradeMessage(trade, config.tradeCommitteeRole, playerConfiguration.useHiddenDevs),
        components: tradeComponents(trade),
        allowed_mentions: { parse: ["users"] },
      },
    };
  },
};
