import MaddenDB from "../../db/madden_db";
import { formatRecord } from "../../export/madden_league_types";
import { Command, MessageComponentInteraction } from "../commands_handler";
import {
  createMessageResponse,
  NoConnectedLeagueError,
  DiscordClient,
  SnallabotTeamEmojis,
  formatTeamMessageName,
} from "../discord_utils";
import LeagueSettingsDB from "../settings_db";
import {
  ChannelId,
  MessageId,
  DiscordIdType,
  GotwSelection,
} from "../settings_db";
import {
  APIApplicationCommandInteractionDataIntegerOption,
  APIApplicationCommandInteractionDataChannelOption,
  APIApplicationCommandInteractionDataSubcommandOption,
  ChannelType,
  APIMessageStringSelectInteractionData,
  ApplicationCommandOptionType,
  ComponentType,
  InteractionResponseType,
  RESTPostAPIApplicationCommandsJSONBody,
} from "discord-api-types/v10";

function emojiId(abbreviation: string): string {
  const emoji =
    SnallabotTeamEmojis[
      abbreviation.toUpperCase() as keyof typeof SnallabotTeamEmojis
    ];
  const match = emoji?.match(/^<a?:[^:]+:(\d+)>$/);
  if (!match)
    throw new Error(`No team reaction emoji available for ${abbreviation}`);
  return match[1];
}

async function react(
  client: DiscordClient,
  channel: ChannelId,
  message: MessageId,
  abbreviation: string,
) {
  const emoji =
    SnallabotTeamEmojis[
      abbreviation.toUpperCase() as keyof typeof SnallabotTeamEmojis
    ];
  if (!emoji) throw new Error(`Missing emoji for ${abbreviation}`);
  const match = emoji.match(/^<a?:([^:]+):(\d+)>$/);
  if (!match) throw new Error(`Invalid emoji for ${abbreviation}`);
  await client.reactToMessage(
    encodeURIComponent(`${match[1]}:${match[2]}`),
    message,
    channel,
  );
}

type VoteFilter = "all" | "away" | "home";
const VOTES_PER_PAGE = 15;

function voteCounts(selection: GotwSelection) {
  const votes = Object.values(selection.votes || {});
  return {
    away: votes.filter((v) => v.teamId === selection.awayTeamId).length,
    home: votes.filter((v) => v.teamId === selection.homeTeamId).length,
  };
}

function announcement(selection: GotwSelection) {
  const counts = voteCounts(selection);
  return `${selection.announcementContent || `# 🏆 Week ${selection.week} — Game of the Week`}
\n**📊 Live votes**
${selection.awayName || "Away"}: **${counts.away}**
${selection.homeName || "Home"}: **${counts.home}**
**Total:** ${counts.away + counts.home}`;
}

function voteDropdown(messageId: string) {
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.StringSelect,
          custom_id: `gotw_votes:${messageId}`,
          placeholder: "See who voted and when",
          min_values: 1,
          max_values: 1,
          options: [
            {
              label: "All votes",
              value: "all",
              description: "View voters from both teams",
            },
            {
              label: "Away votes",
              value: "away",
              description: "View voters for the away team",
            },
            {
              label: "Home votes",
              value: "home",
              description: "View voters for the home team",
            },
          ],
        },
      ],
    },
  ];
}

function details(
  selection: GotwSelection,
  filter: VoteFilter,
  requestedPage: number,
) {
  const votes = Object.entries(selection.votes || {})
    .filter(
      ([, vote]) =>
        filter === "all" ||
        vote.teamId ===
          (filter === "away" ? selection.awayTeamId : selection.homeTeamId),
    )
    .sort((a, b) => a[1].reactedAt - b[1].reactedAt);
  const totalPages = Math.max(1, Math.ceil(votes.length / VOTES_PER_PAGE));
  const page = Math.min(Math.max(requestedPage, 0), totalPages - 1);
  const lines = votes
    .slice(page * VOTES_PER_PAGE, (page + 1) * VOTES_PER_PAGE)
    .map(([userId, vote], i) => {
      const unix = Math.floor(vote.reactedAt / 1000);
      const team =
        vote.teamId === selection.awayTeamId
          ? selection.awayName || "Away"
          : selection.homeName || "Home";
      return `${page * VOTES_PER_PAGE + i + 1}. <@${userId}> — **${team}** — <t:${unix}:f> (<t:${unix}:R>)`;
    });
  const buttons = [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: 2,
          label: "Previous",
          custom_id: `gotw_page:${selection.message.id}:${filter}:${page - 1}`,
          disabled: page === 0,
        },
        {
          type: ComponentType.Button,
          style: 2,
          label: "Next",
          custom_id: `gotw_page:${selection.message.id}:${filter}:${page + 1}`,
          disabled: page >= totalPages - 1,
        },
      ],
    },
  ];
  return {
    content: [
      `**GOTW votes — ${filter.toUpperCase()}** (Page ${page + 1}/${totalPages})`,
      ...(lines.length ? lines : ["No votes yet."]),
      `\n**${votes.length} voter(s)** in this view. Times shown in your Discord timezone.`,
    ].join("\n"),
    components: buttons,
    allowed_mentions: { parse: [] },
  };
}

// * Serialize announcement refreshes within this process to reduce stale scoreboard updates.
const refreshes = new Map<string, Promise<void>>();
function queueRefresh(guildId: string, refresh: () => Promise<void>) {
  const previous = refreshes.get(guildId) || Promise.resolve();
  const next = previous.catch(() => {}).then(refresh);
  refreshes.set(guildId, next);
  void next
    .finally(() => {
      if (refreshes.get(guildId) === next) refreshes.delete(guildId);
    })
    .catch(() => {});
  return next;
}

// * Handles both add and remove gateway events, scoped to the published GOTW message.
export async function trackGotwReaction(
  guildId: string,
  channelId: string,
  messageId: string,
  userId: string,
  reactionEmojiId: string | undefined,
  added: boolean,
  client: DiscordClient,
) {
  if (!reactionEmojiId) return;
  const gotw = (await LeagueSettingsDB.getLeagueSettings(guildId)).commands
    .gotw;
  const current = gotw?.current;
  if (
    !current ||
    current.channel.id !== channelId ||
    current.message.id !== messageId
  )
    return;
  const teamId =
    reactionEmojiId === current.awayEmojiId
      ? current.awayTeamId
      : reactionEmojiId === current.homeEmojiId
        ? current.homeTeamId
        : undefined;
  if (teamId === undefined) return;
  const changed = await LeagueSettingsDB.recordGotwReaction(
    guildId,
    messageId,
    userId,
    teamId,
    added,
  );
  if (!changed) return;
  await queueRefresh(guildId, async () => {
    const latest = (await LeagueSettingsDB.getLeagueSettings(guildId)).commands
      .gotw?.current;
    if (!latest || latest.message.id !== messageId) return;
    await client.editComponentMessage(latest.channel, latest.message, {
      content: announcement(latest),
      components: voteDropdown(latest.message.id),
      allowed_mentions: { parse: [] },
    });
  });
}

export async function getWeeklyGames(leagueId: string, week: number) {
  const [schedule, teams, standings] = await Promise.all([
    MaddenDB.getLatestWeekSchedule(leagueId, week),
    MaddenDB.getLatestTeams(leagueId),
    MaddenDB.getLatestStandings(leagueId),
  ]);

  const standingsMap = new Map(
    standings.map((standing) => [standing.teamId, standing]),
  );
  return schedule.map((game) => {
    const awayTeam = teams.getTeamForId(game.awayTeamId);
    const homeTeam = teams.getTeamForId(game.homeTeamId);
    const awayStanding = standingsMap.get(awayTeam.teamId);
    const homeStanding = standingsMap.get(homeTeam.teamId);
    return {
      scheduleId: game.scheduleId,
      week: game.weekIndex + 1,
      seasonIndex: game.seasonIndex,
      away: {
        id: awayTeam.teamId,
        name: awayTeam.displayName,
        abbreviation: awayTeam.abbrName,
        record: awayStanding ? formatRecord(awayStanding) : "N/A",
      },
      home: {
        id: homeTeam.teamId,
        name: homeTeam.displayName,
        abbreviation: homeTeam.abbrName,
        record: homeStanding ? formatRecord(homeStanding) : "N/A",
      },
    };
  });
}

type WeeklyGame = Awaited<ReturnType<typeof getWeeklyGames>>[number];

function gameLine(game: WeeklyGame, index: number) {
  return `**${index + 1}.** ${game.away.name} (${game.away.record}) @ ${game.home.name} (${game.home.record})`;
}

export default {
  async handleCommand(command: Command) {
    const settings = await LeagueSettingsDB.getLeagueSettings(command.guild_id);
    const subcommand = command.data.options?.[0] as
      APIApplicationCommandInteractionDataSubcommandOption | undefined;
    if (subcommand?.name === "configure") {
      const option = subcommand.options?.find(
        (opt) => opt.name === "channel",
      ) as APIApplicationCommandInteractionDataChannelOption | undefined;
      if (!option?.value)
        return createMessageResponse(
          "Choose a channel for GOTW announcements.",
          { flags: 64 },
        );
      const channel: ChannelId = {
        id: option.value,
        id_type: DiscordIdType.CHANNEL,
      };
      await LeagueSettingsDB.configureGotw(command.guild_id, channel);
      return createMessageResponse(
        `GOTW announcements will be sent to <#${channel.id}>.`,
      );
    }
    if (subcommand?.name !== "select") {
      return createMessageResponse("Use /gotw select or /gotw configure.", {
        flags: 64,
      });
    }
    const leagueId = settings.commands.madden_league?.league_id;
    if (!leagueId) throw new NoConnectedLeagueError(command.guild_id);
    if (!settings.commands.gotw?.channel) {
      return createMessageResponse(
        "Run /gotw configure first to choose the announcement channel.",
        { flags: 64 },
      );
    }

    const weekOption = subcommand.options?.find(
      (option) => option.name === "week",
    ) as APIApplicationCommandInteractionDataIntegerOption | undefined;

    // Without a supplied week, use the first remaining unplayed week.
    const currentSchedule = weekOption
      ? undefined
      : await MaddenDB.getLatestSchedule(leagueId);
    const week: number = Number(
      weekOption?.value ?? (currentSchedule?.[0]?.weekIndex ?? -1) + 1,
    );
    if (!Number.isInteger(week) || week < 1 || week > 23 || week === 22) {
      return createMessageResponse("Invalid week. Use 1–21 or 23.", {
        flags: 64,
      });
    }

    const games = (await getWeeklyGames(leagueId, week)).sort(
      (a, b) => a.scheduleId - b.scheduleId,
    );
    if (games.length === 0) {
      return createMessageResponse(`No games found for Week ${week}.`, {
        flags: 64,
      });
    }

    const season = games[0].seasonIndex;
    const lines = games.map(gameLine);
    const gotwSelectComponents = [
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: `gotw_select:${season}:${week}:${command.member.user.id}`,
            placeholder: "Select the Game of the Week",
            min_values: 1,
            max_values: 1,
            options: games.slice(0, 25).map((game, index) => ({
              label: `${index + 1}. ${game.away.abbreviation} @ ${game.home.abbreviation}`,
              description: `${game.away.record} vs ${game.home.record}`.slice(
                0,
                100,
              ),
              value: String(game.scheduleId),
            })),
          },
        ],
      },
    ];

    return createMessageResponse(
      [
        `# Week ${week} — Game of the Week Selection`,
        ...lines,
        "",
        "Choose a matchup from the dropdown to make it Game of the Week.",
      ]
        .join("\n")
        .slice(0, 2000),
      { components: gotwSelectComponents, allowed_mentions: { parse: [] } },
    );
  },

  commandDefinition(): RESTPostAPIApplicationCommandsJSONBody {
    return {
      name: "gotw",
      description: "Choose a Game of the Week from this week's matchups",
      options: [
        {
          type: ApplicationCommandOptionType.Subcommand,
          name: "configure",
          description:
            "Set the channel where GOTW matchups and votes are posted",
          options: [
            {
              type: ApplicationCommandOptionType.Channel,
              name: "channel",
              description: "Channel for GOTW announcements",
              channel_types: [ChannelType.GuildText],
              required: true,
            },
          ],
        },
        {
          type: ApplicationCommandOptionType.Subcommand,
          name: "select",
          description: "Select the Game of the Week",
          options: [
            {
              type: ApplicationCommandOptionType.Integer,
              name: "week",
              description: "Week to choose from (defaults to the current week)",
              required: false,
              min_value: 1,
              max_value: 23,
            },
          ],
        },
      ],
    };
  },

  async handleInteraction(
    interaction: MessageComponentInteraction,
    client: DiscordClient,
  ) {
    const [action, seasonText, weekText, ownerId] =
      interaction.custom_id.split(":");

    if (action === "gotw_votes" || action === "gotw_page") {
      const selection = (
        await LeagueSettingsDB.getLeagueSettings(interaction.guild_id)
      ).commands.gotw?.current;

      const expectedMessage = seasonText;

      if (!selection || selection.message.id !== expectedMessage) {
        return createMessageResponse("This GOTW vote is no longer active.", {
          flags: 64,
        });
      }

      let filter: VoteFilter;
      let page = 0;

      if (action === "gotw_votes") {
        const value = (
          interaction.data as APIMessageStringSelectInteractionData
        ).values?.[0];

        if (value !== "all" && value !== "away" && value !== "home") {
          return createMessageResponse("Invalid vote filter.", {
            flags: 64,
          });
        }

        filter = value;
      } else {
        if (weekText !== "all" && weekText !== "away" && weekText !== "home") {
          return createMessageResponse("Invalid vote filter.", {
            flags: 64,
          });
        }

        filter = weekText;
        page = Number(ownerId);

        if (!Number.isSafeInteger(page) || page < 0) {
          return createMessageResponse("Invalid page.", {
            flags: 64,
          });
        }
      }

      const data = details(selection, filter, page);

      return action === "gotw_votes"
        ? createMessageResponse(data.content, {
            flags: 64,
            components: data.components,
            allowed_mentions: data.allowed_mentions,
          })
        : {
            type: InteractionResponseType.UpdateMessage,
            data,
          };
    }

    if (action !== "gotw_select") {
      throw new Error("Unknown GOTW interaction");
    }

    if (interaction.member.user.id !== ownerId) {
      return createMessageResponse(
        "Only the person who ran /gotw can choose this game.",
        { flags: 64 },
      );
    }

    const data = interaction.data as APIMessageStringSelectInteractionData;

    if (data.values?.length !== 1) {
      return createMessageResponse("Select exactly one game.", {
        flags: 64,
      });
    }

    const season = Number(seasonText);
    const week = Number(weekText);
    const scheduleId = Number(data.values[0]);

    if (![season, week, scheduleId].every(Number.isSafeInteger)) {
      return createMessageResponse("Invalid game selection.", {
        flags: 64,
      });
    }

    void (async () => {
      try {
        console.time("GOTW_TOTAL");

        const settings = await LeagueSettingsDB.getLeagueSettings(
          interaction.guild_id,
        );

        const leagueId = settings.commands.madden_league?.league_id;

        if (!leagueId) {
          throw new NoConnectedLeagueError(interaction.guild_id);
        }

        const channel = settings.commands.gotw?.channel;

        if (!channel) {
          throw new Error("Run /gotw configure first.");
        }

        console.time("GOTW_FETCH");

        const [schedule, teams, standings] = await Promise.all([
          MaddenDB.getWeekScheduleForSeason(leagueId, week, season),
          MaddenDB.getLatestTeams(leagueId),
          MaddenDB.getLatestStandings(leagueId),
        ]);

        console.timeEnd("GOTW_FETCH");

        const game = schedule.find((item) => item.scheduleId === scheduleId);

        if (!game) {
          throw new Error("That matchup is no longer available.");
        }

        const assignments = teams.getLatestTeamAssignments(
          settings.commands.teams?.assignments || {},
        );

        const away = teams.getTeamForId(game.awayTeamId);
        const home = teams.getTeamForId(game.homeTeamId);

        const awayUser = formatTeamMessageName(
          assignments?.[away.teamId]?.discord_user?.id,
          away.userName,
        );

        const homeUser = formatTeamMessageName(
          assignments?.[home.teamId]?.discord_user?.id,
          home.userName,
        );

        const standingsMap = new Map(
          standings.map((standing) => [standing.teamId, standing]),
        );

        const awayStanding = standingsMap.get(away.teamId);
        const homeStanding = standingsMap.get(home.teamId);

        const awayRecord = awayStanding ? formatRecord(awayStanding) : "N/A";

        const homeRecord = homeStanding ? formatRecord(homeStanding) : "N/A";

        const awayEmojiId = emojiId(away.abbrName);
        const homeEmojiId = emojiId(home.abbrName);

        const awayEmoji =
          SnallabotTeamEmojis[
            away.abbrName.toUpperCase() as keyof typeof SnallabotTeamEmojis
          ];

        const homeEmoji =
          SnallabotTeamEmojis[
            home.abbrName.toUpperCase() as keyof typeof SnallabotTeamEmojis
          ];

        const content = `# 🏆 Week ${week} — Game of the Week
  ### ${awayEmoji} **${away.displayName}** (${awayRecord}) — ${awayUser}
  **vs**
  ### ${homeEmoji} **${home.displayName}** (${homeRecord}) — ${homeUser}`;

        console.time("GOTW_MESSAGE");

        const message = await client.createMessage(channel, content, ["users"]);

        console.timeEnd("GOTW_MESSAGE");

        const selection: GotwSelection = {
          channel,
          message,
          seasonIndex: season,
          week,
          scheduleId,
          announcementContent: content,
          awayName: away.displayName,
          homeName: home.displayName,
          awayTeamId: away.teamId,
          homeTeamId: home.teamId,
          awayEmojiId,
          homeEmojiId,
          votes: {},
        };

        await LeagueSettingsDB.setGotwSelection(
          interaction.guild_id,
          selection,
        );

        await client.editComponentMessage(channel, message, {
          content: announcement(selection),
          components: voteDropdown(message.id),
          allowed_mentions: { parse: [] },
        });

        try {
          await Promise.all([
            react(client, channel, message, away.abbrName),
            react(client, channel, message, home.abbrName),
          ]);
        } catch (error) {
          console.error(
            "GOTW posted but some reactions could not be added:",
            error,
          );
        }

        await client.editOriginalInteraction(interaction.token, {
          content:
            `🏆 GOTW selected and posted in <#${channel.id}>: ` +
            `**${away.displayName} @ ${home.displayName}**.`,
          components: [],
          allowed_mentions: { parse: [] },
        });
      } catch (error) {
        console.error("GOTW selection failed:", error);

        try {
          await client.editOriginalInteraction(interaction.token, {
            content:
              `❌ Failed to create Game of the Week: ` +
              `${error instanceof Error ? error.message : "Unknown error"}`,
            components: [],
            allowed_mentions: { parse: [] },
          });
        } catch (responseError) {
          console.error("Failed to update GOTW interaction:", responseError);
        }
      } finally {
        console.timeEnd("GOTW_TOTAL");
      }
    })();
    return {
      type: InteractionResponseType.DeferredMessageUpdate,
    };
  },
};
