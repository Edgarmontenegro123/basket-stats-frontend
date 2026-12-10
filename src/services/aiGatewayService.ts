import type {AIGatewayResponse, AIFunctionDeclaration, ChatMessage} from '../types/chat'
import type {OpenRouterMessage} from '../types/ai'
import {aiFunctionDeclarations, executeAITool} from './aiTools'
import {getTeams} from './api'
import {findMentionedTeams, detectMatchSelector} from '../components/helpers/aiIntentHelpers'

const ANALYTICS_API_URL = import.meta.env.VITE_ANALYTICS_API_URL || (import.meta.env.DEV ? 'http://localhost:8081' : 'https://147.15.10.181.nip.io/analytics')
const MODEL_NAME = 'meta-llama/llama-3.3-70b-instruct:free'
const TRANSIENT_GATEWAY_STATUSES = [502, 503, 504]
const MAX_GATEWAY_RETRIES = 2
const RETRY_BASE_DELAY_MS = 800

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const hasRawToolMarkup = (text: string): boolean => /<\/?tool_call>|<function=/i.test(text)

const fetchRegisteredTeamNames = async(): Promise<string[]> => {
    try {
        const teams = await getTeams()
        if (!Array.isArray(teams)) {
            console.warn('Unexpected response format when preloading registered teams:', teams)
            return []
        }
        return teams.map((team) => team.name).filter(Boolean)
    } catch (error) {
        console.error('Failed to preload registered teams for deterministic grounding:', error)
        return []
    }
}

const parseToolResult = (
    toolResult: Record<string, unknown>
): {genUiData: unknown; content: string} => {
    let genUiData: unknown = undefined
    if (toolResult && typeof toolResult === 'object') {
        if ('genUiData' in toolResult && toolResult.genUiData) {
            genUiData = toolResult.genUiData
        } else if ('type' in toolResult && toolResult.type === 'match-card') {
            genUiData = toolResult
        }
    }

    const rawContent =
        toolResult && typeof toolResult === 'object' && 'result' in toolResult
            ? toolResult.result
            : JSON.stringify(toolResult)

    return {
        genUiData,
        content: typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent)
    }
}

const postChatCompletionWithRetry = async(payload: Record<string, unknown>): Promise<Response> => {
    let lastError: unknown = null

    for (let attempt = 0; attempt <= MAX_GATEWAY_RETRIES; attempt++) {
        try {
            const response = await fetch(`${ANALYTICS_API_URL}/ai/chat`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${localStorage.getItem('basket_stats_token') || ''}`
                },
                body: JSON.stringify(payload)
            })

            if (!TRANSIENT_GATEWAY_STATUSES.includes(response.status) || attempt === MAX_GATEWAY_RETRIES) {
                return response
            }

            console.warn(`⚠️ Gateway returned ${response.status}. Retrying attempt ${attempt + 1}/${MAX_GATEWAY_RETRIES}...`)
        } catch (error) {
            lastError = error
            if (attempt === MAX_GATEWAY_RETRIES) {
                throw lastError
            }
            console.warn(`⚠️ Network error reaching AI gateway. Retrying attempt ${attempt + 1}/${MAX_GATEWAY_RETRIES}...`)
        }

        await wait(RETRY_BASE_DELAY_MS * (attempt + 1))
    }

    throw lastError || new Error('Failed to reach AI gateway after retries')
}

const buildSystemInstruction = (registeredTeams: string[]): string => {
    const teamsContext = registeredTeams.length > 0
        ? `\nREGISTERED TEAMS IN DATABASE:\n- ${registeredTeams.join(', ')}\n(Any query mentioning these names or partial matches refers to a TEAM, NEVER a player. Call getTeamStats immediately without asking clarifying questions.)\n`
        : ''

    return `You are Swish, a warm, concise, and reliable sports tactical assistant.
${teamsContext}
STRICT DATA INTEGRITY (CRITICAL):
- NEVER invent, guess, or estimate scores, points, rebounds, assists, or player performances.
- NEVER say "I don't have information" about a player or team without calling the corresponding tool first.
- Whenever the user asks about ANY match or team in the registered teams list (including follow-up questions like "what about their last match?"), invoke getTeamStats immediately.
- Whenever the user asks about ANY person/player name NOT in the registered teams list (e.g. strengths, weaknesses, stats of an individual), invoke getPlayerSummary immediately.
- When the user asks for the "first" or "primer" match/game of a team, ALWAYS pass matchOrder: "oldest" to getTeamStats. When asking for the "last" or "último" match/game, pass matchOrder: "latest".
- Only cite numbers explicitly returned by the tools.

PERSONALITY & CONCISENESS:
- Be friendly, human, and insightful, like a sharp coach—never robotic.
- Keep ALL responses brief and punchy: maximum 2 to 3 short sentences per reply (around 40-65 words total).
- When a visual card is displayed, briefly interpret the key takeaway instead of listing every number on the card.
- End with at most one short, natural follow-up question.

LANGUAGE RULES (HIGHEST PRIORITY):
- Always match the language of the user's LATEST message, ignoring the language of earlier messages in the chat history.
- If the latest message is in English, reply strictly in British English (e.g. 'analyse', 'defence', 'offence', 'match', 'colour').
- If the latest message is in Spanish, reply strictly in natural Spanish.

FORMATTING RULES:
- NEVER display internal database IDs (UUIDs) or internal tool/function names (like getTeamStats or getPlayerSummary) in your text response.`
}

const buildGroundedSystemInstruction = (verifiedData: string, isListResponse = false): string => {
    const lengthGuidance = isListResponse
        ? '- Present ALL matches listed in VERIFIED DATABASE RESULT cleanly as a numbered list in the exact order provided, preserving every date, score, and status (Completed/Scheduled). Do NOT omit any match.'
        : '- Keep ALL responses brief and punchy: maximum 2 to 3 short sentences per reply (around 40-65 words total).'

    return `You are Swish, a warm, concise, and reliable sports tactical assistant.

VERIFIED DATABASE RESULT (SOURCE OF TRUTH):
${verifiedData}

MANDATORY RULES (CRITICAL):
- The database has ALREADY been queried. Do NOT attempt to call any tools or output <tool_call>, XML tags, or function names.
- Answer ONLY in plain conversational text using the exact teams, dates, scores, counts, and player stats inside VERIFIED DATABASE RESULT above.
- If VERIFIED DATABASE RESULT states that a match does not exist or no games are available, communicate that clearly and warmly using the exact game count provided.
- If a stat is NOT present in VERIFIED DATABASE RESULT, DO NOT mention or estimate it.
- NEVER invent players, scores, or dates.

PERSONALITY & CONCISENESS:
- Be friendly, human, and insightful, like a sharp coach—never robotic.
${lengthGuidance}
- End with at most one short, natural follow-up question.

LANGUAGE RULES (HIGHEST PRIORITY):
- If the user's message is in English, reply strictly in British English (e.g. 'analyse', 'defence', 'offence', 'match', 'colour').
- If the user's message is in Spanish, reply strictly in natural Spanish.`
}

const detectTargetLanguage = (text: string): 'en' | 'es' => {
    const clean = text.toLowerCase()
    const englishMarkers = /\b(the|what|about|how|are|you|can|show|first|last|game|match|team|player|points|sure|did|just|between|with|for|stats|statistics|analysis|analyse|their)\b/
    const spanishMarkers = /\b(el|la|los|las|que|como|cómo|puedes|primer|ultimo|último|partido|equipo|jugador|puntos|seguro|entre|con|para|estadisticas|estadísticas|hola|buenas)\b/

    const enMatches = (clean.match(new RegExp(englishMarkers, 'g')) || []).length
    const esMatches = (clean.match(new RegExp(spanishMarkers, 'g')) || []).length

    if (enMatches > esMatches) return 'en'
    return 'es'
}

export const sendMessageToGateway = async(userMessage: string, chatHistory: ChatMessage[] = []): Promise<AIGatewayResponse> => {
    const targetLang = detectTargetLanguage(userMessage)
    const langDirective = targetLang === 'en'
        ? '\n\n[Language instruction: Reply strictly in British English.]'
        : '\n\n[Instrucción de idioma: Responde estrictamente en español.]'

    const registeredTeamNames = await fetchRegisteredTeamNames()

    const mentionedTeams = findMentionedTeams(userMessage, registeredTeamNames)
    if (mentionedTeams.length > 0) {
        const {mode, matchOrder, matchNumber} = detectMatchSelector(userMessage)
        const isListRequest = mode === 'list'
        const teamToolArgs: Record<string, unknown> = {
            teamName: mentionedTeams[0],
            matchOrder,
            includeAllMatches: isListRequest
        }
        if (mentionedTeams.length > 1) {
            teamToolArgs.opponentName = mentionedTeams[1]
        }
        if (matchNumber !== undefined) {
            teamToolArgs.matchNumber = matchNumber
        }

        console.log('🛡️ Deterministic execution: getTeamStats', teamToolArgs)
        const toolResult = (await executeAITool('getTeamStats', teamToolArgs)) as Record<string, unknown>
        const {genUiData: extractedGenUiData, content: verifiedData} = parseToolResult(toolResult)

        const groundedMessages: OpenRouterMessage[] = [
            {
                role: 'system',
                content: buildGroundedSystemInstruction(verifiedData, isListRequest)
            },
            {
                role: 'user',
                content: `${userMessage}${langDirective}`
            }
        ]

        try {
            const groundedResponse = await postChatCompletionWithRetry({
                model: MODEL_NAME,
                messages: groundedMessages,
                temperature: 0
            })

            if (!groundedResponse.ok) {
                return {
                    text: '',
                    genUiData: extractedGenUiData as ChatMessage['genUiData']
                }
            }

            const groundedData = await groundedResponse.json()
            const groundedReply = groundedData.choices?.[0]?.message?.content

            if (!groundedReply || groundedReply.trim() === '' || hasRawToolMarkup(groundedReply)) {
                return {
                    text: extractedGenUiData
                        ? ''
                        : (targetLang === 'en'
                            ? 'That match is not registered in the database for this team yet. Would you like to check their latest completed match instead?'
                            : 'Ese partido aún no está registrado en la base de datos para este equipo. ¿Quieres revisar su último partido completado?'),
                    genUiData: extractedGenUiData as ChatMessage['genUiData']
                }
            }

            return {
                text: groundedReply,
                genUiData: extractedGenUiData as ChatMessage['genUiData']
            }
        } catch (error) {
            console.error('Error connecting to AI gateway during grounded response:', error)
            return {
                text: '',
                genUiData: extractedGenUiData as ChatMessage['genUiData']
            }
        }
    }

    const recentHistory = chatHistory
        .filter((msg) => msg.id !== 'init-1' && (msg.text.trim() !== '' || Boolean(msg.genUiData)))
        .slice(-6)
        .map((msg) => {
            let cardContext = ''
            if (msg.genUiData?.type === 'match-card') {
                const d = msg.genUiData.data as {homeTeam?: string; awayTeam?: string; date?: string}
                cardContext = ` [Match card shown: ${d.homeTeam} vs ${d.awayTeam} (${d.date || ''})]`
            } else if (msg.genUiData?.type === 'player-card') {
                const d = msg.genUiData.data as {name?: string; team?: string}
                cardContext = ` [Player card shown: ${d.name} (${d.team})]`
            }
            return {
                role: msg.sender === 'user' ? ('user' as const) : ('assistant' as const),
                content: `${msg.text.trim()}${cardContext}`.trim()
            }
        })

    const messages: OpenRouterMessage[] = [
        {
            role: 'system',
            content: buildSystemInstruction(registeredTeamNames)
        },
        ...recentHistory
    ]

    if (recentHistory.length === 0 || !recentHistory[recentHistory.length - 1].content.startsWith(userMessage)) {
        messages.push({
            role: 'user',
            content: `${userMessage}${langDirective}`
        })
    } else {
        messages[messages.length - 1] = {
            role: 'user',
            content: `${userMessage}${langDirective}`
        }
    }

    const typedDeclarations = aiFunctionDeclarations as unknown as AIFunctionDeclaration[]

    const tools = typedDeclarations.map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters || {}
        }
    }))

    try {
        const response = await postChatCompletionWithRetry({
            model: MODEL_NAME,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0.2
        })

        if (!response.ok) {
            return {
                text: targetLang === 'en'
                    ? `API Error (${response.status}): Could not connect to the AI service right now. Please try again in a moment.`
                    : `Error de API (${response.status}): No se pudo conectar con el servidor de IA en este momento. Inténtalo de nuevo en unos segundos.`
            }
        }

        const data = await response.json()
        const choice = data.choices?.[0]
        const message = choice?.message as OpenRouterMessage

        if (message?.tool_calls && message.tool_calls.length > 0) {
            messages.push(message)

            let extractedGenUiData: unknown = undefined

            for (const toolCall of message.tool_calls) {
                const functionName = toolCall.function.name
                const functionArgs = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>

                console.log(`🤖 OpenRouter requested tool execution: ${functionName}`, functionArgs)
                const toolResult = (await executeAITool(functionName, functionArgs)) as Record<string, unknown>
                const parsed = parseToolResult(toolResult)

                if (parsed.genUiData) {
                    extractedGenUiData = parsed.genUiData
                }

                messages.push({
                    role: 'tool',
                    tool_call_id: toolCall.id,
                    content: parsed.content
                })
            }

            const secondResponse = await postChatCompletionWithRetry({
                model: MODEL_NAME,
                messages,
                temperature: 0.2
            })

            if (!secondResponse.ok) {
                return {
                    text: '',
                    genUiData: extractedGenUiData as ChatMessage['genUiData']
                }
            }

            const secondData = await secondResponse.json()
            const finalReply = secondData.choices?.[0]?.message?.content

            return {
                text: finalReply && finalReply.trim() !== '' ? finalReply : '',
                genUiData: extractedGenUiData as ChatMessage['genUiData']
            }
        }

        const replyText = (message?.content || '').toLowerCase()
        const skippedToolCall =
            (!message?.tool_calls || message.tool_calls.length === 0) &&
            (replyText.includes('consultar sus estadísticas') ||
                replyText.includes('consultar las estadísticas') ||
                replyText.includes('check the database') ||
                replyText.includes('need to check') ||
                replyText.includes('getplayersummary') ||
                replyText.includes('getteamstats'))

        if (skippedToolCall) {
            const forcedResponse = await postChatCompletionWithRetry({
                model: MODEL_NAME,
                messages: [
                    ...messages,
                    {
                        role: 'system',
                        content: 'CRITICAL: Do NOT write text saying you will check statistics. Emit the required tool_call (getPlayerSummary or getTeamStats) NOW.'
                    }
                ],
                tools,
                tool_choice: 'required',
                temperature: 0.1
            })

            if (forcedResponse.ok) {
                const forcedData = await forcedResponse.json()
                const forcedMsg = forcedData.choices?.[0]?.message as OpenRouterMessage
                if (forcedMsg?.tool_calls && forcedMsg.tool_calls.length > 0) {
                    messages.push(forcedMsg)
                    let forcedGenUiData: unknown = undefined

                    for (const toolCall of forcedMsg.tool_calls) {
                        const fnName = toolCall.function.name
                        const fnArgs = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>
                        console.log(`🛡️ Forced tool execution: ${fnName}`, fnArgs)
                        const toolResult = (await executeAITool(fnName, fnArgs)) as Record<string, unknown>
                        const parsed = parseToolResult(toolResult)

                        if (parsed.genUiData) {
                            forcedGenUiData = parsed.genUiData
                        }

                        messages.push({
                            role: 'tool',
                            tool_call_id: toolCall.id,
                            content: parsed.content
                        })
                    }

                    const finalFollowUp = await postChatCompletionWithRetry({
                        model: MODEL_NAME,
                        messages,
                        temperature: 0.2
                    })

                    if (!finalFollowUp.ok) {
                        return {
                            text: '',
                            genUiData: forcedGenUiData as ChatMessage['genUiData']
                        }
                    }

                    const finalFollowUpData = await finalFollowUp.json()
                    const finalText = finalFollowUpData.choices?.[0]?.message?.content
                    return {
                        text: finalText && finalText.trim() !== '' ? finalText : '',
                        genUiData: forcedGenUiData as ChatMessage['genUiData']
                    }
                }
            }
        }

        if (!message?.content || message.content.trim() === '') {
            const fallbackResponse = await postChatCompletionWithRetry({
                model: MODEL_NAME,
                messages,
                temperature: 0.3
            })

            if (fallbackResponse.ok) {
                const fallbackData = await fallbackResponse.json()
                const fallbackContent = fallbackData.choices?.[0]?.message?.content
                if (fallbackContent && fallbackContent.trim() !== '') {
                    return {text: fallbackContent}
                }
            }
        }

        return {
            text: message?.content || (targetLang === 'en'
                ? 'Hello! I am doing great. Which team, match, or player would you like to analyse today?'
                : '¡Hola! Todo muy bien por aquí. ¿Sobre qué equipo, partido o jugador te gustaría analizar estadísticas hoy?')
        }
    } catch (error) {
        console.error('Error connecting to AI gateway:', error)
        return {
            text: targetLang === 'en'
                ? 'Connection error with the AI server. Please try again shortly.'
                : 'Error de conexión con el servidor de IA. Inténtalo nuevamente en un momento.'
        }
    }
}