import {getPlayerStatsByGameId} from './api'
import type {TeamGame, GamePlayerStat} from '../types/ai'
import {parseGameTimestamp, formatDateToDDMMYYYY} from '../components/helpers/formatDate'

const getGameDateValue = (game: TeamGame): unknown => {
    const g = game as unknown as Record<string, unknown>
    return g.date ?? g.game_date ?? g.match_date ?? g.created_at ?? ''
}

export const formatGameDate = (game: TeamGame): string => {
    return formatDateToDDMMYYYY(String(getGameDateValue(game) || ''))
}

export const isCompletedGame = (game: TeamGame): boolean => {
    return game.status?.toLowerCase() === 'completed'
}

export const isScheduledGame = (game: TeamGame): boolean => {
    return game.status?.toLowerCase() === 'scheduled'
}

export const sortGamesChronologically = (gamesList: TeamGame[]): TeamGame[] => {
    return [...gamesList].sort((a, b) => {
        const timeA = parseGameTimestamp(getGameDateValue(a))
        const timeB = parseGameTimestamp(getGameDateValue(b))
        if (timeA !== timeB) return timeA - timeB
        return String(a.id).localeCompare(String(b.id))
    })
}

export const findFirstGameWithStats = async(
    orderedGames: TeamGame[],
): Promise<{game: TeamGame; players: GamePlayerStat[]} | null> => {
    for (const game of orderedGames) {
        try {
            const gamePlayers = (await getPlayerStatsByGameId(game.id)) as GamePlayerStat[]
            const playersList = Array.isArray(gamePlayers) ? gamePlayers : []
            if (playersList.length > 0) {
                return {game, players: playersList}
            }
        } catch (statsError) {
            console.warn(`Could not load player stats for game ${game.id}:`, statsError)
        }
    }
    return null
}