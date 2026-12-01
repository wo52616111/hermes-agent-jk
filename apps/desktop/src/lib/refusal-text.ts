/**
 * A gateway refusal's reason code with the human why under it.
 *
 * `error.data.detail` (gateway/session_controls.py::_refusal_data) carries what the code cannot:
 * `model_resolution_failed` on its own tells the user nothing to act on. One rule for every desktop
 * surface that shows a refusal — the error toast (store/notifications) and the deferred-pick event
 * channel — so no path can show the bare code while another shows the sentence. With no detail the
 * code IS the display text, exactly as before.
 */
export function refusalDisplayText(reason: string, detail: unknown): string {
  const why = typeof detail === 'string' ? detail.trim() : ''

  return why && why !== reason ? `${reason}\n${why}` : reason
}

/** The `data` a refusal's reason code rides, on any thrown gateway error. */
interface RefusalLike {
  data?: { detail?: unknown; reason?: unknown }
}

/**
 * `refusalDisplayText` for a thrown error, or null when *error* is not a bare-code refusal that
 * names a detail — every other error keeps its own message, and a refusal without a detail reads as
 * it always did.
 */
export function refusalTextWithDetail(error: unknown): null | string {
  if (!(error instanceof Error)) {
    return null
  }

  const reason = error.message.trim()
  const data = (error as RefusalLike).data

  if (!reason || data?.reason !== reason) {
    return null
  }

  const text = refusalDisplayText(reason, data.detail)

  return text === reason ? null : text
}
