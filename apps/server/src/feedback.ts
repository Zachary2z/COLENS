// A discussion review can suppress a claim but cannot invent a replacement.
export function needsOfferSummary(message: string, brief: string, review: { cardOnly?: boolean }) {
  return review.cardOnly === true && !!message.trim() && !!brief.trim()
}
