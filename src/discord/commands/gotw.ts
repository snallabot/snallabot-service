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
import { ChannelId, MessageId } from "../settings_db";
import {
  APIApplicationCommandInteractionDataIntegerOption,
  APIMessageStringSelectInteractionData,
  ApplicationCommandOptionType,
  ComponentType,
  InteractionResponseType,
  RESTPostAPIApplicationCommandsJSONBody,
} from "discord-api-types/v10";


async function react(client: DiscordClient, channel: ChannelId, message: MessageId, emoji: SnallabotTeamEmojis) {
  await client.reactToMessage(`${emoji}`, message, channel)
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
    const leagueId = settings.commands.madden_league?.league_id;
    if (!leagueId) throw new NoConnectedLeagueError(command.guild_id);

    const weekOption = command.data.options?.find(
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
          type: ApplicationCommandOptionType.Integer,
          name: "week",
          description: "Week to choose from (defaults to the current week)",
          required: false,
          min_value: 1,
          max_value: 23,
        },
      ],
    };
  },
// need to store the info of who reacts to the message and also react to the message
// // create a componet that shows who voted for who, and maybe keep time stamp
  async handleInteraction(interaction: MessageComponentInteraction, client: DiscordClient) {
    const [action, seasonText, weekText, ownerId] =
      interaction.custom_id.split(":");
    if (action !== "gotw_select") throw new Error("Unknown GOTW interaction");
    if (interaction.member.user.id !== ownerId) {
      return createMessageResponse(
        "Only the person who ran /gotw can choose this game.",
        { flags: 64 },
      );
    }

    const data = interaction.data as APIMessageStringSelectInteractionData;
    if (data.values?.length !== 1) {
      return createMessageResponse("Select exactly one game.", { flags: 64 });
    }

    const season = Number(seasonText);
    const week = Number(weekText);
    const scheduleId = Number(data.values[0]);
    if (![season, week, scheduleId].every(Number.isSafeInteger)) {
      return createMessageResponse("Invalid game selection.", { flags: 64 });
    }

    const settings = await LeagueSettingsDB.getLeagueSettings(
      interaction.guild_id,
    );

    const leagueId = settings.commands.madden_league?.league_id;
    if (!leagueId) throw new NoConnectedLeagueError(interaction.guild_id);

    // Re-fetch from the same season and week rather than trusting a client-supplied ID.
    const [schedule, teams, standings] = await Promise.all([
      MaddenDB.getWeekScheduleForSeason(leagueId, week, season),
      MaddenDB.getLatestTeams(leagueId),
      MaddenDB.getLatestStandings(leagueId),
    ]);
    const assignments = teams.getLatestTeamAssignments(settings.commands.teams?.assignments || {})

    const game = schedule.find((item) => item.scheduleId === scheduleId);
    if (!game)
      return createMessageResponse("That matchup is no longer available.", {
        flags: 64,
      });

    const away = teams.getTeamForId(game.awayTeamId);
    const home = teams.getTeamForId(game.homeTeamId);
    const awayUser = formatTeamMessageName(assignments?.[away.teamId]?.discord_user?.id, teams.getTeamForId(game.awayTeamId)?.userName)
    const homeUser = formatTeamMessageName(assignments?.[home.teamId]?.discord_user?.id, teams.getTeamForId(game.homeTeamId)?.userName)
    const standingsMap = new Map(standings.map((item) => [item.teamId, item]));
    const awayRecord = standingsMap.has(away.teamId)
      ? formatRecord(standingsMap.get(away.teamId)!)
      : "N/A";
    const homeRecord = standingsMap.has(home.teamId)
      ? formatRecord(standingsMap.get(home.teamId)!)
      : "N/A";
    return {
      type: InteractionResponseType.UpdateMessage,
      data: {
        content: `# 🏆 Week ${week} — Game of the Week\n**${awayUser} (${awayRecord}) @ ${homeUser} (${homeRecord})**\nSelected by <@${ownerId}>.`,
        components: [],
        allowed_mentions: { parse: ["users"] },
      },
    };
  },
};
