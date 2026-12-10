import {normaliseText} from './normaliseText'

export interface MatchSelector {
    mode: 'single' | 'list'
    matchOrder: 'oldest' | 'latest'
    matchNumber?: number
}

const IGNORED_TEAM_WORDS = new Set([
    'club',
    'team',
    'basket',
    'basquet',
    'basketball',
    'bc',
    'de',
    'del',
    'la',
    'el',
    'los',
    'las'
])

const ORDINAL_MAP: Record<string, number> = {
    primer: 1, primero: 1, primera: 1, first: 1, '1ro': 1, '1er': 1, '1st': 1,
    segundo: 2, segunda: 2, second: 2, '2do': 2, '2nd': 2,
    tercer: 3, tercero: 3, tercera: 3, third: 3, '3ro': 3, '3er': 3, '3rd': 3,
    cuarto: 4, cuarta: 4, fourth: 4, '4to': 4, '4th': 4,
    quinto: 5, quinta: 5, fifth: 5, '5to': 5, '5th': 5,
    sexto: 6, sexta: 6, sixth: 6, '6to': 6, '6th': 6,
    septimo: 7, septima: 7, seventh: 7, '7mo': 7, '7th': 7,
    octavo: 8, octava: 8, eighth: 8, '8vo': 8, '8th': 8,
    noveno: 9, novena: 9, ninth: 9, '9no': 9, '9th': 9,
    decimo: 10, decima: 10, tenth: 10, '10mo': 10, '10th': 10
}

const isMatchListRequest = (cleanMessage: string): boolean => {
    return /\b(todos los partidos|los partidos|partidos jugados|partidos agendados|agendados|programados|proximos partidos|fixture|calendario|historial|lista|listame|organiza|organizame|ordena|ordename|all matches|all games|schedule|upcoming|fixtures)\b/.test(cleanMessage)
}

export const findMentionedTeams = (userMessage: string, registeredTeams: string[]): string[] => {
    const cleanMsg = normaliseText(userMessage)
    if (!cleanMsg || registeredTeams.length === 0) return []

    const matched: Array<{team: string; position: number}> = []

    for (const team of registeredTeams) {
        const cleanTeam = normaliseText(team)
        if (!cleanTeam) continue

        const exactIndex = cleanMsg.indexOf(cleanTeam)
        if (exactIndex !== -1) {
            matched.push({team, position: exactIndex})
            continue
        }

        const significantWords = cleanTeam
            .split(' ')
            .filter((word) => word.length >= 4 && !IGNORED_TEAM_WORDS.has(word))

        for (const word of significantWords) {
            const wordMatch = cleanMsg.match(new RegExp(`\\b${word}\\b`))
            if (wordMatch && wordMatch.index !== undefined) {
                matched.push({team, position: wordMatch.index})
                break
            }
        }
    }

    return matched
        .sort((a, b) => a.position - b.position)
        .map((item) => item.team)
}

export const detectMatchSelector = (userMessage: string): MatchSelector => {
    const clean = normaliseText(userMessage)

    if (isMatchListRequest(clean)) {
        const wantsDescending = /\b(mas nuevo al mas antiguo|mas reciente al mas antiguo|descendente|newest first|latest first)\b/.test(clean)
        return {
            mode: 'list',
            matchOrder: wantsDescending ? 'latest' : 'oldest'
        }
    }

    if (/\b(penultimo|penultima|anteultimo|anteultima|second to last)\b/.test(clean)) {
        return {mode: 'single', matchOrder: 'latest', matchNumber: -2}
    }

    const numericMatch = clean.match(/\b(?:partido|juego|encuentro|fecha|jornada|game|match)\s+(\d+)\b/)
    if (numericMatch) {
        const parsed = Number(numericMatch[1])
        if (parsed >= 1) {
            return {mode: 'single', matchOrder: 'oldest', matchNumber: parsed}
        }
    }

    const tokens = clean.split(' ')
    for (const token of tokens) {
        if (token in ORDINAL_MAP) {
            return {mode: 'single', matchOrder: 'oldest', matchNumber: ORDINAL_MAP[token]}
        }
    }

    if (/\b(oldest|antiguo|inicial)\b/.test(clean)) {
        return {mode: 'single', matchOrder: 'oldest', matchNumber: 1}
    }

    return {mode: 'single', matchOrder: 'latest'}
}