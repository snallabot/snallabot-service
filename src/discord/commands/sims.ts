import { Command, MessageComponentInteraction } from "../commands_handler"
import { DiscordClient, NoConnectedLeagueError, deferMessage } from "../discord_utils"
import { APIMessageStringSelectInteractionData, ApplicationCommandType, ButtonStyle, ComponentType, InteractionResponseType, RESTPostAPIApplicationCommandsJSONBody, SeparatorSpacingSize } from "discord-api-types/v10"
import { MADDEN_SEASON } from "../../export/madden_league_types"
import LeagueSettingsDB, { UserId } from "../settings_db"
import { discordLeagueView } from "../../db/view"
import { getSims } from "../discord_utils"
import { SimResult } from "../../db/events"

enum SortOrder {
  BY_TOTAL = "bt",
  BY_FW = "bw",
  BY_FL = "bs"
}
export type SeasonSelection = { si: number, p?: number, so?: SortOrder }
const USERS_PER_PAGE = 10
const CUM_SIMS = -10

async function showSeasonSims(token: string, client: DiscordClient, league: string, requestedSeason?: number, paginatedIndex?: number, sortOrder: SortOrder = SortOrder.BY_TOTAL) {
  try {
    const allSims = await getSims(league)

    if (allSims.length === 0) {
      await client.editOriginalInteraction(token, {
        flags: 32768,
        components: [
          {
            type: ComponentType.TextDisplay,
            content: "No sims found for this league."
          }
        ]
      })
      return
    }
    let seasonSims = []
    let currentSeason = 0
    const seasons = [...new Set(allSims.map(ws => ws.seasonIndex))].sort((a, b) => a - b)
    if (requestedSeason === CUM_SIMS) {
      seasonSims = allSims
      currentSeason = CUM_SIMS
    } else {

      currentSeason = requestedSeason ?? Math.max(...seasons)

      // Filter sims for the selected season
      seasonSims = allSims.filter(sim => sim.seasonIndex === currentSeason)
    }

    // Group sims by user and categorize by result type
    const userStatsMap = new Map<string, { forceWins: number, forceLosses: number, fairSims: number, total: number }>()

    for (const sim of seasonSims) {
      // Only count homeUser and awayUser, ignore confirmed/requested users
      if (!sim.homeUser || !sim.awayUser) {
        continue; // Skip sims without both users
      }

      // Initialize users if they don't exist
      if (!userStatsMap.has(sim.homeUser.id)) {
        userStatsMap.set(sim.homeUser.id, { forceWins: 0, forceLosses: 0, fairSims: 0, total: 0 })
      }
      if (!userStatsMap.has(sim.awayUser.id)) {
        userStatsMap.set(sim.awayUser.id, { forceWins: 0, forceLosses: 0, fairSims: 0, total: 0 })
      }

      const homeStats = userStatsMap.get(sim.homeUser.id)!
      const awayStats = userStatsMap.get(sim.awayUser.id)!

      // Increment totals for both users
      homeStats.total++
      awayStats.total++

      // Categorize the sim result based on who wins/loses
      switch (sim.result) {
        case SimResult.FORCE_WIN_HOME:
          homeStats.forceWins++
          awayStats.forceLosses++
          break
        case SimResult.FORCE_WIN_AWAY:
          awayStats.forceWins++
          homeStats.forceLosses++
          break
        case SimResult.FAIR_SIM:
          homeStats.fairSims++
          awayStats.fairSims++
          break
        default:
          // Default to fair sim for any unknown results
          homeStats.fairSims++
          awayStats.fairSims++
          break
      }
    }

    // Build the message
    let message = ""
    if (currentSeason === CUM_SIMS) {
      message = `# All Sims \n`
    } else {
      message = `# Season ${currentSeason + MADDEN_SEASON} Sims\n`
    }

    if (userStatsMap.size === 0) {
      message += "No sims"
    } else {
      // Sort users by total sims (descending)
      const sortedUsers = Array.from(userStatsMap.entries())
        .filter(([userId, stats]) => stats.total > 0)
        .sort((a, b) => {
          if (sortOrder === SortOrder.BY_TOTAL) {
            return b[1].total - a[1].total
          } else if (sortOrder === SortOrder.BY_FL) {
            return b[1].forceLosses - a[1].forceLosses
          } else {
            return b[1].forceWins - a[1].forceWins
          }
        })

      // Pagination logic
      const startIndex = paginatedIndex || 0
      const endIndex = Math.min(sortedUsers.length, startIndex + USERS_PER_PAGE)
      const paginatedUsers = sortedUsers.slice(startIndex, endIndex)

      for (const [userId, stats] of paginatedUsers) {
        message += `<@${userId}>: `
        const parts = []
        if (stats.forceWins > 0) {
          parts.push(`**${stats.forceWins}** FW`)
        }
        if (stats.forceLosses > 0) {
          parts.push(`**${stats.forceLosses}** FL`)
        }
        if (stats.fairSims > 0) {
          parts.push(` **${stats.fairSims}** FS`)
        }
        message += parts.join(' • ')
        message += "\n"
      }

      // Add summary stats
      const totalForceWins = Array.from(userStatsMap.values()).reduce((sum, stats) => sum + stats.forceWins, 0)
      const totalForceLosses = Array.from(userStatsMap.values()).reduce((sum, stats) => sum + stats.forceLosses, 0)
      const totalFairSims = Array.from(userStatsMap.values()).reduce((sum, stats) => sum + stats.fairSims, 0) / 2

      message += `\n**Season Summary:**\n`

      const summaryParts = []
      if (totalForceWins > 0) summaryParts.push(`Force Wins: **${totalForceWins}**`)
      if (totalForceLosses > 0) summaryParts.push(`Force Losses: **${totalForceLosses}**`)
      if (totalFairSims > 0) summaryParts.push(`Fair Sims: **${totalFairSims}**`)

      if (summaryParts.length > 0) {
        message += summaryParts.join(' • ')
      }
    }

    // Create season selector dropdown
    const seasonOptions = seasons.map(s => ({
      label: `Season ${s + MADDEN_SEASON}`,
      value: JSON.stringify({ si: s, p: 0 } as SeasonSelection)
    })).concat([{ label: `All Sims`, value: JSON.stringify({ si: CUM_SIMS, p: 0 } as SeasonSelection) }])
    const paginationButtons = []
    if (userStatsMap.size > USERS_PER_PAGE) {
      const startIndex = paginatedIndex || 0
      const totalUsers = Array.from(userStatsMap.entries()).filter(([userId, stats]) => stats.total > 0).length

      paginationButtons.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.Button,
            style: ButtonStyle.Secondary,
            label: "Back",
            custom_id: JSON.stringify({
              si: currentSeason,
              p: Math.max(startIndex - USERS_PER_PAGE, 0),
              so: sortOrder,
              n: 0
            }),
            disabled: startIndex === 0
          },
          {
            type: ComponentType.Button,
            style: ButtonStyle.Secondary,
            label: "Next",
            custom_id: JSON.stringify({
              si: currentSeason,
              p: Math.min(startIndex + USERS_PER_PAGE, totalUsers),
              so: sortOrder,
              n: 1
            }),
            disabled: startIndex + USERS_PER_PAGE >= totalUsers
          }
        ]
      })
    }
    await client.editOriginalInteraction(token, {
      flags: 32768,
      components: [
        {
          type: ComponentType.TextDisplay,
          content: message
        },
        {
          type: ComponentType.Separator,
          divider: true,
          spacing: SeparatorSpacingSize.Small
        },
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.Button,
              style: ButtonStyle.Secondary,
              label: "By Total",
              custom_id: JSON.stringify({
                si: currentSeason,
                p: 0,
                so: SortOrder.BY_TOTAL
              }),
              disabled: SortOrder.BY_TOTAL === sortOrder
            },
            {
              type: ComponentType.Button,
              style: ButtonStyle.Secondary,
              label: "By FW",
              custom_id: JSON.stringify({
                si: currentSeason,
                p: 0,
                so: SortOrder.BY_FW
              }),
              disabled: SortOrder.BY_FW === sortOrder
            },
            {
              type: ComponentType.Button,
              style: ButtonStyle.Secondary,
              label: "By FL",
              custom_id: JSON.stringify({
                si: currentSeason,
                p: 0,
                so: SortOrder.BY_FL
              }),
              disabled: SortOrder.BY_FL === sortOrder
            },
          ]
        },
        ...paginationButtons,
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: "sims_season_selector",
              placeholder: currentSeason === CUM_SIMS ? `All Sims` : `Season ${currentSeason + MADDEN_SEASON}`,
              options: seasonOptions
            }
          ]
        }
      ]
    })
  } catch (e) {
    await client.editOriginalInteraction(token, {
      flags: 32768,
      components: [
        {
          type: ComponentType.TextDisplay,
          content: `Failed to show sims: ${e}`
        }
      ]
    })
  }
}

export default {
  async handleCommand(command: Command, client: DiscordClient) {
    const { guild_id } = command

    const leagueSettings = await LeagueSettingsDB.getLeagueSettings(guild_id)
    if (!leagueSettings.commands.madden_league?.league_id) {
      throw new NoConnectedLeagueError(guild_id)
    }
    const league = leagueSettings.commands.madden_league.league_id

    showSeasonSims(command.token, client, league)
    return deferMessage()
  },

  commandDefinition(): RESTPostAPIApplicationCommandsJSONBody {
    return {
      name: "sims",
      description: "View sim statistics by season",
      type: ApplicationCommandType.ChatInput,
    }
  },

  async handleInteraction(interaction: MessageComponentInteraction, client: DiscordClient) {
    try {
      const guildId = interaction.guild_id
      const discordLeague = await discordLeagueView.createView(guildId)
      const leagueId = discordLeague?.leagueId

      if (!leagueId) {
        throw new Error("No league found")
      }
      if (interaction.custom_id === "sims_season_selector") {

        const selectorData = interaction.data as APIMessageStringSelectInteractionData
        const selection = JSON.parse(selectorData.values[0]) as SeasonSelection
        showSeasonSims(interaction.token, client, leagueId, selection.si, selection.p, selection.so)
      } else {
        const selection = JSON.parse(interaction.custom_id) as SeasonSelection
        showSeasonSims(interaction.token, client, leagueId, selection.si, selection.p, selection.so)
      }
    } catch (e) {
      await client.editOriginalInteraction(interaction.token, {
        flags: 32768,
        components: [
          {
            type: ComponentType.TextDisplay,
            content: `Could not handle sims interaction. Error: ${e}`
          }
        ]
      })
    }

    return {
      type: InteractionResponseType.DeferredMessageUpdate,
    }
  }
}
