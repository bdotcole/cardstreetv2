/**
 * The support assistant's brief on one case (an order, or a ticket with its
 * order), as the admin panes show it. Written by Claude from the case data
 * lib/supportAssist.server gathers; it informs a person who then decides.
 * Isomorphic: no server imports.
 */

export interface CaseBriefReply {
    to: 'buyer' | 'seller'
    /** Where the reply belongs: on their ticket, or in the support shop's chat with them. */
    channel: 'ticket' | 'support_chat'
    thai: string
    english: string
    userId: string | null
    name: string | null
    /** Set when channel is 'ticket'. */
    ticketId: string | null
}

export interface CaseBrief {
    /** What happened, in order: two to four plain sentences. */
    situation: string[]
    /** Where it stands now. */
    standing: string
    /** One action the team can take now, with the reason. */
    nextStep: string
    /** Something to check or do first; empty when there is nothing. */
    caution: string
    reply: CaseBriefReply | null
    generatedAt: string
}

/** Why a brief could not be written, for a message that says what to do about it. */
export type AssistErrorCode = 'no_key' | 'auth' | 'billing' | 'rate_limit' | 'refused' | 'not_found' | 'unavailable'

export const ASSIST_ERROR_TEXT: Record<AssistErrorCode, string> = {
    no_key: 'Claude is not switched on yet. Add ANTHROPIC_API_KEY to the Vercel project and redeploy.',
    auth: 'The Anthropic API key was refused. Check ANTHROPIC_API_KEY in Vercel.',
    billing: 'The Anthropic account is out of credit or has a billing problem.',
    rate_limit: 'Claude is busy right now. Try again in a minute.',
    refused: 'Claude declined to write this brief. Read the case directly.',
    not_found: 'That case was not found.',
    unavailable: 'Claude could not be reached just now. Try again.',
}
