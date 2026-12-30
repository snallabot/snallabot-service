import { APIApplicationCommandInteractionDataSubcommandOption, APIApplicationCommandInteractionDataChannelOption, APIApplicationCommandInteractionDataIntegerOption, ComponentType } from "discord-api-types/v10";
import { Command } from "../commands_handler";
import { createMessageResponse, NoConnectedLeagueError } from "../discord_utils";
import LeagueSettingsDB, { ChannelId, DiscordIdType } from "../settings_db";
import { getWeeklyGames } from "./gotw";





export default {
  async handleCommand(command: Command) {
    const settings = await LeagueSettingsDB.getLeagueSettings(command.guild_id);
    const subcommand = command.data.options?.[0] as APIApplicationCommandInteractionDataSubcommandOption | undefined;
    if (subcommand?.name === "configure") {
      const option = subcommand.options?.find(opt => opt.name === "channel") as APIApplicationCommandInteractionDataChannelOption | undefined;
      if (!option?.value) return createMessageResponse("Choose a channel for active check announcements.", { flags: 64 });
      const channel: ChannelId = { id: option.value, id_type: DiscordIdType.CHANNEL };
      await LeagueSettingsDB.configureGotw(command.guild_id, channel);
      return createMessageResponse(`GOTW announcements will be sent to <#${channel.id}>.`);
    }
    if (subcommand?.name !== "select") {
      return createMessageResponse("Use /gotw select or /gotw configure.", { flags: 64 });
    }
    const leagueId = settings.commands.madden_league?.league_id;
    if (!leagueId) throw new NoConnectedLeagueError(command.guild_id);
    if (!settings.commands.gotw?.channel) {
      return createMessageResponse("Run /gotw configure first to choose the announcement channel.", { flags: 64 });
    }

    const weekOption = subcommand.options?.find(
      (option) => option.name === "week",
    ) as APIApplicationCommandInteractionDataIntegerOption | undefined;

  }}